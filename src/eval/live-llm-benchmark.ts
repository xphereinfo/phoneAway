import type { LlmAdapter, LlmMessage, LlmToolCall } from "../adapters/llm.js";
import { TicketOrderSinkAdapter } from "../adapters/ticket-order-sink.js";
import { checkOpeningHours } from "../menu/hours.js";
import { DEFAULT_TEST_RESTAURANT_HOURS } from "../menu/loader.js";
import { buildMenuQaSystemPrompt } from "../menu/menu-search.js";
import { DeterministicOrderEngine } from "../ordering/order-engine.js";
import { ORDER_TOOL_DEFINITIONS, OrderToolExecutor } from "../ordering/tools.js";
import type { CallStore } from "../storage/call-store.js";
import { percentile } from "../telemetry/metrics.js";
import type { Cart, ConfirmedOrder, Restaurant } from "../types/domain.js";
import type { MenuSnapshotV1 } from "../types/menu.js";
import { GOLDEN_CALLS, type GoldenFixture, type GoldenLiveTurn } from "./golden-calls.js";
import { estimate3MinCallUsd } from "./llm-cost.js";

/** Wednesday lunch, inside Cedar & Spice opening hours. Closed-pickup fixtures override this. */
export const DEFAULT_EVAL_NOW_UTC = "2026-12-16T18:00:00.000Z";

export interface LiveTurnResult {
  scenarioId: string;
  passed: boolean;
  toolsExpected: number;
  toolsMatched: number;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  error?: string;
}

export interface ProviderRunSummary {
  provider: string;
  model: string;
  scenariosPassed: number;
  scenariosTotal: number;
  toolsMatched: number;
  toolsExpected: number;
  errors: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  inputTokens: number;
  outputTokens: number;
  estCostPer3MinUsd: number;
}

export interface LiveReplayOptions {
  timeoutMs?: number;
  /** Delay between live requests. 0 means no pause. */
  paceMs?: number;
}

function blob(call: LlmToolCall): string {
  return JSON.stringify(call.arguments ?? {}).toLowerCase();
}

export function scoreLiveTurn(
  turn: GoldenLiveTurn,
  text: string,
  toolCalls: LlmToolCall[]
): { passed: boolean; toolsExpected: number; toolsMatched: number } {
  const expected = turn.expectTools ?? [];
  let toolsMatched = 0;
  const used = new Set<number>();
  for (const want of expected) {
    const index = toolCalls.findIndex((call, i) => {
      if (used.has(i) || call.name !== want.name) return false;
      if (!want.argIncludes) return true;
      return blob(call).includes(want.argIncludes.toLowerCase());
    });
    if (index >= 0) {
      used.add(index);
      toolsMatched++;
    }
  }
  const textOk =
    !turn.expectTextAny ||
    turn.expectTextAny.length === 0 ||
    turn.expectTextAny.some((phrase) => text.toLowerCase().includes(phrase.toLowerCase()));
  const absentOk = (turn.expectAbsentTools ?? []).every(
    (name) => !toolCalls.some((call) => call.name === name)
  );
  return {
    passed: toolsMatched === expected.length && textOk && absentOk,
    toolsExpected: expected.length,
    toolsMatched,
  };
}

function evalRestaurant(menu: MenuSnapshotV1): Restaurant {
  return {
    id: menu.restaurantId,
    name: menu.restaurantName,
    status: "test",
    timezone: "America/New_York",
    taxRateBps: menu.taxRateBps,
    prepMinutes: 20,
    hours: DEFAULT_TEST_RESTAURANT_HOURS,
    holidayHours: null,
    transferE164: null,
    maxOrderCents: 25000,
    tapawayTenantId: null,
    tapawayLocationId: null,
    createdAt: "2026-12-09T12:00:00Z",
  };
}

/** In-memory store so the replay can run the real order tools without D1. */
function createEvalStore(): CallStore {
  let orderSeq = 100;
  const orders = new Map<string, ConfirmedOrder>();
  return {
    async lookupRestaurantByNumber() {
      return null;
    },
    async getRestaurantById() {
      return null;
    },
    async getDailyNeurons() {
      return 0;
    },
    async recordBenchmarkUsage() {},
    async getCallByProviderId() {
      return null;
    },
    async upsertCallStart(record) {
      return { call: record, created: true };
    },
    async recordCallTurn() {},
    async finalizeCall() {},
    isRecordingEnabled() {
      return false;
    },
    async saveCallRecording() {
      return null;
    },
    async getCachedGreetingAudio() {
      return null;
    },
    async putCachedGreetingAudio() {},
    async getNextDailyOrderNumber() {
      orderSeq += 1;
      return orderSeq;
    },
    async saveOrderIdempotent(order) {
      const existing = orders.get(order.id);
      if (existing) return { order: existing, created: false };
      orders.set(order.id, order);
      return { order, created: true };
    },
    async updateSubmittedOrder(order) {
      orders.set(order.id, order);
      return order;
    },
    async markOrderSubmitted() {},
    async getOrderById(orderId) {
      return orders.get(orderId) ?? null;
    },
    async listOrders() {
      return [...orders.values()];
    },
    async findRecentSubmittedOrdersByCallerHash(_restaurantId, callerHash, sinceIso) {
      return [...orders.values()].filter(
        (order) =>
          (order.status === "submitted" || order.status === "confirmed") &&
          order.createdAt >= sinceIso &&
          order.callbackHash === callerHash
      );
    },
    async listCallsForTranscriptLog() {
      return { calls: [], total: 0, turnsByCallId: {}, reviewsByCallId: {} };
    },
    async getCallTranscriptDetail() {
      return null;
    },
    async upsertCallTurnReview() {
      return null;
    },
  };
}

function cartSummary(cart: Cart): string {
  const parts: string[] = [];
  if (cart.items.length === 0) {
    parts.push("items=none");
  } else {
    parts.push(
      `items=${cart.items
        .map((item) => {
          const size = item.sizeCopy ? ` (${item.sizeCopy})` : "";
          const mods =
            item.modifiers.length > 0 ? ` [${item.modifiers.map((mod) => mod.nameCopy).join(", ")}]` : "";
          const note = item.note ? ` note="${item.note}"` : "";
          return `${item.qty}x ${item.nameCopy}${size}${mods}${note}`;
        })
        .join("; ")}`
    );
  }
  if (cart.customerFirstName) parts.push(`name=${cart.customerFirstName}`);
  if (cart.pickupAt) parts.push(`pickup=${cart.isScheduled ? "scheduled" : "asap"}@${cart.pickupAt}`);
  return parts.join(" | ");
}

function tomorrowDate(localDate: string): string {
  const [year, month, day] = localDate.split("-").map(Number);
  const next = new Date(Date.UTC(year!, month! - 1, day! + 1));
  return next.toISOString().slice(0, 10);
}

function buildTurnSystemPrompt(
  restaurant: Restaurant,
  menu: MenuSnapshotV1,
  caller: string,
  now: Date,
  executor: OrderToolExecutor
): string {
  const pending = executor.getPendingItemSelection();
  const cart = executor.getCart();
  const extraItemIds = [
    ...(pending ? [pending.itemId] : []),
    ...cart.items.map((item) => item.itemRef),
  ];
  const { systemPrompt } = buildMenuQaSystemPrompt(restaurant, menu, caller, now, {
    extraItemIds,
    maxSearchMatches: cart.items.length > 0 || pending ? 4 : 6,
    compactContext: cart.items.length > 0 || Boolean(pending),
  });
  const hours = checkOpeningHours(restaurant.hours, restaurant.holidayHours, restaurant.timezone, now);
  const pendingLine = pending
    ? `\nPENDING ITEM AWAITING CHOICE: ${pending.itemName} (id=${pending.itemId}${
        pending.sizeSoFar ? `, size=${pending.sizeSoFar}` : ""
      }${
        pending.modifiersSoFar.length > 0 ? `, choices_so_far=[${pending.modifiersSoFar.join(", ")}]` : ""
      }${
        pending.missingGroupName
          ? `, missing=${pending.missingGroupName}: ${(pending.missingOptions ?? []).join(", ")}`
          : ""
      }).`
    : "";
  const checkout = executor.getCheckoutState(now.getTime());
  return [
    systemPrompt,
    `CURRENT TIME: ${hours.localDate} ${hours.localTime} ${restaurant.timezone} (${hours.dayOfWeek}). Tomorrow is ${tomorrowDate(hours.localDate)}. Use this clock for pickup dates. Do not invent a year.`,
    `CURRENT CART: ${cartSummary(cart)}${pendingLine}`,
    `CHECKOUT STATE: ${checkout}.`,
    "Use the provided tools for cart changes, pickup times, read-backs, and confirmation. Never compute totals yourself.",
  ].join("\n");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runLiveScenarios(
  adapter: LlmAdapter,
  model: string,
  menu: MenuSnapshotV1,
  scenarios: GoldenFixture[] = GOLDEN_CALLS,
  timeoutMs = 20000,
  options: LiveReplayOptions = {}
): Promise<LiveTurnResult[]> {
  const restaurant = evalRestaurant(menu);
  const paceMs = Math.max(0, options.paceMs ?? 0);
  const callTimeoutMs = options.timeoutMs ?? timeoutMs;
  const results: LiveTurnResult[] = [];
  let madeRequest = false;

  for (const scenario of scenarios) {
    const nowMs = Date.parse(scenario.closedPickup?.nowUtc ?? DEFAULT_EVAL_NOW_UTC);
    const store = createEvalStore();
    const executor = new OrderToolExecutor({
      callId: `eval-${scenario.id}`,
      restaurant,
      menuSnapshotId: "eval-menu",
      menu,
      engine: new DeterministicOrderEngine(),
      store,
      orderSink: new TicketOrderSinkAdapter(store),
      callbackHash: null,
      nowMs: () => nowMs,
    });
    const history: LlmMessage[] = [];

    for (let turnIndex = 0; turnIndex < scenario.liveTurns.length; turnIndex++) {
      const turn = scenario.liveTurns[turnIndex]!;
      if (madeRequest && paceMs > 0) await sleep(paceMs);
      madeRequest = true;

      const system = buildTurnSystemPrompt(restaurant, menu, turn.caller, new Date(nowMs), executor);
      const messages: LlmMessage[] = [
        { role: "system", content: system },
        ...history,
        { role: "user", content: turn.caller },
      ];
      const started = Date.now();
      try {
        const response = await adapter.respond(messages, ORDER_TOOL_DEFINITIONS, {
          model,
          temperature: 0.2,
          maxTokens: 180,
          timeoutMs: callTimeoutMs,
        });
        const scored = scoreLiveTurn(turn, response.text, response.toolCalls);
        results.push({
          scenarioId: scenario.id,
          latencyMs: Math.max(0, Date.now() - started),
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          ...scored,
        });

        history.push({ role: "user", content: turn.caller });
        history.push({
          role: "assistant",
          content: response.text,
          ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
        });
        for (const call of response.toolCalls) {
          let resultText = "";
          try {
            const executed = await executor.execute(
              { id: call.id, name: call.name, arguments: call.arguments },
              { turnId: turnIndex, callerText: turn.caller, recentCallerText: turn.caller }
            );
            resultText = JSON.stringify({
              ok: executed.ok,
              code: executed.data["code"] ?? null,
              message: executed.data["message"] ?? executed.mandatorySpokenText ?? null,
            });
          } catch (err) {
            resultText = JSON.stringify({
              ok: false,
              message: err instanceof Error ? err.message : String(err),
            });
          }
          history.push({ role: "tool", content: resultText, toolCallId: call.id });
        }
      } catch (err) {
        results.push({
          scenarioId: scenario.id,
          passed: false,
          toolsExpected: turn.expectTools?.length ?? 0,
          toolsMatched: 0,
          latencyMs: Math.max(0, Date.now() - started),
          inputTokens: 0,
          outputTokens: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return results;
}

export function summarizeProviderRun(
  provider: string,
  model: string,
  results: LiveTurnResult[]
): ProviderRunSummary {
  const byScenario = new Map<string, LiveTurnResult[]>();
  for (const result of results) {
    const list = byScenario.get(result.scenarioId) ?? [];
    list.push(result);
    byScenario.set(result.scenarioId, list);
  }
  const successful = results.filter((result) => !result.error);
  const latencies = successful.map((result) => result.latencyMs);
  const inputTokens = results.reduce((sum, result) => sum + result.inputTokens, 0);
  const outputTokens = results.reduce((sum, result) => sum + result.outputTokens, 0);
  const toolsMatched = results.reduce((sum, result) => sum + result.toolsMatched, 0);
  const toolsExpected = results.reduce((sum, result) => sum + result.toolsExpected, 0);
  return {
    provider,
    model,
    scenariosPassed: [...byScenario.values()].filter((turns) => turns.every((turn) => turn.passed)).length,
    scenariosTotal: byScenario.size,
    toolsMatched,
    toolsExpected,
    errors: results.length - successful.length,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    maxMs: latencies.length > 0 ? Math.max(...latencies) : null,
    inputTokens,
    outputTokens,
    estCostPer3MinUsd: estimate3MinCallUsd(
      provider,
      model,
      inputTokens,
      outputTokens,
      successful.length
    ),
  };
}

function cell(value: string | number | null, width: number): string {
  const text = value === null || value === undefined ? "-" : String(value);
  return text.length >= width ? text.slice(0, width) : text.padEnd(width);
}

export function formatComparisonTable(rows: ProviderRunSummary[]): string {
  const header = [
    cell("provider", 16),
    cell("model", 42),
    cell("scenarios", 12),
    cell("tools", 10),
    cell("errors", 8),
    cell("p50", 8),
    cell("p95", 8),
    cell("max", 8),
    cell("in tok", 10),
    cell("out tok", 10),
    cell("$/3min", 10),
  ].join(" ");
  const lines = rows.map((row) =>
    [
      cell(row.provider, 16),
      cell(row.model, 42),
      cell(`${row.scenariosPassed}/${row.scenariosTotal}`, 12),
      cell(row.toolsExpected > 0 ? `${row.toolsMatched}/${row.toolsExpected}` : "n/a", 10),
      cell(row.errors, 8),
      cell(row.p50Ms, 8),
      cell(row.p95Ms, 8),
      cell(row.maxMs, 8),
      cell(row.inputTokens, 10),
      cell(row.outputTokens, 10),
      cell(row.estCostPer3MinUsd.toFixed(4), 10),
    ].join(" ")
  );
  return [header, ...lines].join("\n");
}

export function parseEvalPaceMs(raw: string | undefined): number {
  const parsed = Number(raw ?? "0");
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.round(parsed);
}
