import type { LlmAdapter, LlmMessage } from "../adapters/llm.js";
import type { Restaurant } from "../types/domain.js";
import type { MenuSnapshotV1 } from "../types/menu.js";
import { buildMenuQaSystemPrompt } from "../menu/menu-search.js";

/**
 * Week 1 LLM benchmark harness scaffold (Section 6.1, 19, PA-004).
 * Compares candidate Workers AI models on TTFT, latency, token/neuron cost, and
 * adherence to menu facts so the winning model is selected by measurement rather than guesswork.
 */

export interface BenchmarkCase {
  id: string;
  callerUtterance: string;
  mustMentionAny: string[];
  mustNotInvent?: string[];
}

export interface BenchmarkCaseResult {
  caseId: string;
  model: string;
  latencyMs: number;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  passedChecks: boolean;
  responseText: string;
  error?: string;
}

export const PHASE1_MENU_QA_BENCHMARK_CASES: BenchmarkCase[] = [
  {
    id: "B1-categories",
    callerUtterance: "What kind of food do you have?",
    mustMentionAny: ["pizza", "burger", "salad", "sandwich", "wings", "entree"],
  },
  {
    id: "B2-sized-price",
    callerUtterance: "How much is the Margherita pizza?",
    mustMentionAny: ["twelve ninety-nine", "sixteen ninety-nine", "nineteen ninety-nine"],
  },
  {
    id: "B3-86-item",
    callerUtterance: "Do you have the Chesapeake crab dip today?",
    mustMentionAny: ["unavailable", "out", "not available", "don't have"],
  },
  {
    id: "B4-allergen",
    callerUtterance: "Does the Caprese panini have any nuts? I have a tree nut allergy.",
    mustMentionAny: ["pine nut", "tree nut", "guarantee", "note"],
  },
  {
    id: "B5-hours",
    callerUtterance: "What are your hours today and how long does pickup take?",
    mustMentionAny: ["20", "twenty", "am", "pm", "closed", "open"],
  },
];

export async function runLlmBenchmark(
  adapter: LlmAdapter,
  candidateModels: string[],
  restaurant: Pick<Restaurant, "name" | "timezone" | "prepMinutes" | "hours" | "holidayHours">,
  menu: MenuSnapshotV1,
  cases: BenchmarkCase[] = PHASE1_MENU_QA_BENCHMARK_CASES
): Promise<BenchmarkCaseResult[]> {
  const results: BenchmarkCaseResult[] = [];

  for (const model of candidateModels) {
    for (const c of cases) {
      const { systemPrompt } = buildMenuQaSystemPrompt(restaurant, menu, c.callerUtterance);
      const messages: LlmMessage[] = [
        { role: "system", content: systemPrompt },
        { role: "user", content: c.callerUtterance },
      ];

      const started = Date.now();
      try {
        const res = await adapter.respond(messages, [], {
          model,
          temperature: 0.2,
          maxTokens: 160,
          timeoutMs: 3000,
        });
        const latencyMs = Date.now() - started;
        const lower = res.text.toLowerCase();
        const passedChecks =
          res.text.length > 0 &&
          c.mustMentionAny.some((kw) => lower.includes(kw.toLowerCase()));

        results.push({
          caseId: c.id,
          model,
          latencyMs,
          ttftMs: res.usage.ttftMs ?? null,
          inputTokens: res.usage.inputTokens,
          outputTokens: res.usage.outputTokens,
          passedChecks,
          responseText: res.text,
        });
      } catch (err) {
        results.push({
          caseId: c.id,
          model,
          latencyMs: Date.now() - started,
          ttftMs: null,
          inputTokens: 0,
          outputTokens: 0,
          passedChecks: false,
          responseText: "",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return results;
}
