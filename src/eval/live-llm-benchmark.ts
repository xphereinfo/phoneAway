import type { LlmAdapter, LlmToolCall } from "../adapters/llm.js";
import { buildMenuQaSystemPrompt } from "../menu/menu-search.js";
import { DEFAULT_TEST_RESTAURANT_HOURS } from "../menu/loader.js";
import { ORDER_TOOL_DEFINITIONS } from "../ordering/tools.js";
import { percentile } from "../telemetry/metrics.js";
import type { MenuSnapshotV1 } from "../types/menu.js";
import { GOLDEN_CALLS, type GoldenFixture, type GoldenLiveTurn } from "./golden-calls.js";
import { estimate3MinCallUsd } from "./llm-cost.js";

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
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  inputTokens: number;
  outputTokens: number;
  estCostPer3MinUsd: number;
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

export async function runLiveScenarios(
  adapter: LlmAdapter,
  model: string,
  menu: MenuSnapshotV1,
  scenarios: GoldenFixture[] = GOLDEN_CALLS,
  timeoutMs = 20000
): Promise<LiveTurnResult[]> {
  const restaurant = {
    name: menu.restaurantName,
    timezone: "America/New_York",
    prepMinutes: 20,
    hours: DEFAULT_TEST_RESTAURANT_HOURS,
    holidayHours: null,
  };
  const results: LiveTurnResult[] = [];

  for (const scenario of scenarios) {
    for (const turn of scenario.liveTurns) {
      const { systemPrompt } = buildMenuQaSystemPrompt(restaurant, menu, turn.caller);
      const started = Date.now();
      try {
        const response = await adapter.respond(
          [
            { role: "system", content: systemPrompt },
            { role: "user", content: turn.caller },
          ],
          ORDER_TOOL_DEFINITIONS,
          { model, temperature: 0.2, maxTokens: 180, timeoutMs }
        );
        const scored = scoreLiveTurn(turn, response.text, response.toolCalls);
        results.push({
          scenarioId: scenario.id,
          latencyMs: Math.max(0, Date.now() - started),
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          ...scored,
        });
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
  const latencies = results.map((result) => result.latencyMs);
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
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    maxMs: latencies.length > 0 ? Math.max(...latencies) : null,
    inputTokens,
    outputTokens,
    estCostPer3MinUsd: estimate3MinCallUsd(provider, model, inputTokens, outputTokens, results.length),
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
