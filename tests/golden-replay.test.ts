import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LlmAdapter, LlmMessage, LlmToolCall } from "../src/adapters/llm.js";
import {
  isCallerHoldRequest,
  shouldReplayUnheardReply,
  utteranceMayContinue,
} from "../src/durable-objects/call-session-core.js";
import { GOLDEN_CALLS, GOLDEN_TAGS, type GoldenLiveTurn } from "../src/eval/golden-calls.js";
import { estimateTurnUsd } from "../src/eval/llm-cost.js";
import {
  formatComparisonTable,
  parseEvalPaceMs,
  runLiveScenarios,
  scoreLiveTurn,
  summarizeProviderRun,
} from "../src/eval/live-llm-benchmark.js";
import {
  checkOpeningHours,
  extractSpokenPickupTime,
  validateScheduledPickupTime,
} from "../src/menu/hours.js";
import { DEFAULT_TEST_RESTAURANT_HOURS } from "../src/menu/loader.js";
import { resolveMenuItem, resolveOptionInGroup } from "../src/ordering/order-engine.js";
import { isNameSupportedByCallerSpeech } from "../src/ordering/tools.js";
import type { MenuSnapshotV1 } from "../src/types/menu.js";

async function loadMenu(): Promise<MenuSnapshotV1> {
  return JSON.parse(
    await readFile(resolve(process.cwd(), "data/menus/test-restaurant-menu.v1.json"), "utf8")
  ) as MenuSnapshotV1;
}

describe("golden call replay", () => {
  it("covers the staging scenarios with deterministic menu, name, hesitation, and hours checks", async () => {
    const menu = await loadMenu();
    const tags = new Set(GOLDEN_CALLS.flatMap((fixture) => fixture.tags));
    for (const tag of GOLDEN_TAGS) expect(tags.has(tag)).toBe(true);
    expect(GOLDEN_CALLS.every((fixture) => fixture.liveTurns.length > 0)).toBe(true);
    expect(JSON.stringify(GOLDEN_CALLS)).not.toMatch(/\+1\d{10}/);

    for (const fixture of GOLDEN_CALLS) {
      for (const expectResolve of fixture.resolve ?? []) {
        const resolved = resolveMenuItem(menu, expectResolve.query);
        expect(resolved.kind, fixture.id + " " + expectResolve.query).toBe(expectResolve.kind);
        if (expectResolve.name && resolved.kind === "matched") {
          expect(resolved.item.name).toBe(expectResolve.name);
        }
        if (expectResolve.nameExcludes && resolved.kind === "matched") {
          expect(resolved.item.name).not.toContain(expectResolve.nameExcludes);
        }
        if (expectResolve.candidatesInclude && resolved.kind === "ambiguous") {
          const names = resolved.candidates.map((item) => item.name);
          for (const name of expectResolve.candidatesInclude) expect(names).toContain(name);
        }
      }
      for (const name of fixture.names ?? []) {
        expect(isNameSupportedByCallerSpeech(name.name, name.spoken)).toBe(name.ok);
      }
      for (const text of fixture.hesitation?.continue ?? []) expect(utteranceMayContinue(text)).toBe(true);
      for (const text of fixture.hesitation?.replay ?? []) expect(shouldReplayUnheardReply(text)).toBe(true);
      for (const text of fixture.hesitation?.hold ?? []) expect(isCallerHoldRequest(text)).toBe(true);
      if (fixture.closedPickup) {
        const now = new Date(fixture.closedPickup.nowUtc);
        const hours = checkOpeningHours(DEFAULT_TEST_RESTAURANT_HOURS, null, "America/New_York", now);
        expect(hours.acceptsImmediatePickup).toBe(false);
        expect(extractSpokenPickupTime(fixture.closedPickup.spoken)).toBe(fixture.closedPickup.localTime);
        const scheduled = validateScheduledPickupTime(
          DEFAULT_TEST_RESTAURANT_HOURS,
          null,
          "America/New_York",
          20,
          { localDate: fixture.closedPickup.localDate, localTime: fixture.closedPickup.localTime },
          now
        );
        expect(scheduled.valid).toBe(true);
      }
    }

    const side = menu.modifierGroups.find((group) => group.name === "Choice of Side");
    const protein = menu.modifierGroups.find((group) => group.name === "Add Protein");
    const dressing = menu.modifierGroups.find((group) => group.name === "Salad Dressing");
    const temp = menu.modifierGroups.find((group) => group.name === "Cook Temperature");
    expect(side && resolveOptionInGroup(side, "crispy onion rings")?.name).toBe("Crispy Onion Rings");
    expect(protein && resolveOptionInGroup(protein, "grilled chicken")?.name).toBe("Grilled Chicken Breast");
    expect(dressing && resolveOptionInGroup(dressing, "ranch")?.name).toBe("Buttermilk Ranch");
    expect(temp && resolveOptionInGroup(temp, "medium")?.name).toBe("Medium");
  });

  it("scores a perfect replay and prints the comparison table without calling a provider", async () => {
    const menu = await loadMenu();
    const scripted = GOLDEN_CALLS.flatMap((fixture) => fixture.liveTurns);
    let cursor = 0;
    const seen: LlmMessage[][] = [];
    const adapter: LlmAdapter = {
      name: "scripted",
      async respond(messages) {
        seen.push(messages);
        const turn: GoldenLiveTurn = scripted[cursor++]!;
        const toolCalls: LlmToolCall[] = (turn.expectTools ?? []).map((tool, index) => ({
          id: `t-${cursor}-${index}`,
          name: tool.name,
          arguments: { item: tool.argIncludes ?? "", note: tool.argIncludes ?? "" },
        }));
        return {
          text: turn.expectTextAny?.[0] ?? "Sure thing.",
          toolCalls,
          model: "scripted",
          usage: { inputTokens: 100, outputTokens: 20 },
        };
      },
    };

    const results = await runLiveScenarios(adapter, "scripted", menu, GOLDEN_CALLS, 1000);
    expect(results.every((result) => result.passed)).toBe(true);

    const secondWingsTurn = seen.find((messages) =>
      messages.some((message) => message.role === "user" && message.content.includes("tiramisu"))
    );
    expect(secondWingsTurn?.some((message) => message.role === "user" && message.content.includes("twelve chicken wings"))).toBe(
      true
    );
    expect(secondWingsTurn?.some((message) => message.role === "tool")).toBe(true);
    expect(secondWingsTurn?.[0]?.content).toContain("CURRENT CART");
    expect(secondWingsTurn?.[0]?.content).toContain("CURRENT TIME");

    const closedTurn = seen.find((messages) =>
      messages.some((message) => message.role === "user" && message.content.includes("twelve PM tomorrow"))
    );
    expect(closedTurn?.[0]?.content).toContain("2026-12-14");
    expect(closedTurn?.[0]?.content).toContain("2026-12-15");

    const summary = summarizeProviderRun("gemini", "gemini-3.1-flash-lite", results);
    expect(summary.scenariosPassed).toBe(summary.scenariosTotal);
    expect(summary.toolsMatched).toBe(summary.toolsExpected);
    expect(summary.errors).toBe(0);
    expect(summary.p50Ms).not.toBeNull();
    expect(summary.estCostPer3MinUsd).toBeGreaterThan(0);
    expect(estimateTurnUsd("gemini", "gemini-3.1-flash-lite", 1_000_000, 1_000_000)).toBeCloseTo(1.75);
    expect(estimateTurnUsd("gemini", "gemini-3.5-flash-lite", 1_000_000, 1_000_000)).toBeCloseTo(2.8);
    expect(parseEvalPaceMs(undefined)).toBe(0);
    expect(parseEvalPaceMs("4500")).toBe(4500);
    const table = formatComparisonTable([summary]);
    expect(table).toContain("gemini-3.1-flash-lite");
    expect(table).toContain("scenarios");
    expect(table).toContain("errors");
    expect(table).toContain("$/3min");

    const withError = summarizeProviderRun("gemini", "gemini-3.1-flash-lite", [
      { ...results[0]!, latencyMs: 40, error: undefined },
      {
        scenarioId: "broken",
        passed: false,
        toolsExpected: 1,
        toolsMatched: 0,
        latencyMs: 5,
        inputTokens: 0,
        outputTokens: 0,
        error: "Gemini HTTP 404: model is no longer available",
      },
    ]);
    expect(withError.errors).toBe(1);
    expect(withError.maxMs).toBe(40);
    expect(formatComparisonTable([withError])).toContain("1");

    const missed = scoreLiveTurn(
      { caller: "wings", expectTools: [{ name: "add_item", argIncludes: "wing" }] },
      "",
      [{ id: "1", name: "add_item", arguments: { item: "salad" } }]
    );
    expect(missed.passed).toBe(false);
    expect(missed.toolsMatched).toBe(0);
  });
});
