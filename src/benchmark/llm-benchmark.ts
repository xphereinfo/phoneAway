import type { LlmAdapter, LlmMessage } from "../adapters/llm.js";
import { buildMenuQaSystemPrompt } from "../menu/menu-search.js";
import { ORDER_TOOL_DEFINITIONS } from "../ordering/tools.js";
import {
  DEFAULT_LLM_NEURONS_PER_1K_IN,
  DEFAULT_LLM_NEURONS_PER_1K_OUT,
  percentile,
} from "../telemetry/metrics.js";
import type { Restaurant } from "../types/domain.js";
import type { MenuSnapshotV1 } from "../types/menu.js";

/**
 * Default candidate Workers AI models for the staging Week 1 benchmark (Section 14.2, PA-004).
 * Chosen by measurement in the benchmark rather than locked in ahead of time.
 */
export const ARCHITECTURE_CANDIDATE_MODELS: readonly string[] = [
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  "@cf/openai/gpt-oss-20b",
] as const;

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
  estimatedNeurons: number;
  passedChecks: boolean;
  responseText: string;
  error?: string;
}

export interface ToolBenchmarkResult {
  passed: boolean;
  latencyMs: number;
  ttftMs: number | null;
  inputTokens: number;
  outputTokens: number;
  estimatedNeurons: number;
  toolNames: string[];
  error?: string;
}

export interface ModelBenchmarkSummary {
  model: string;
  correctAnswers: number;
  totalQuestions: number;
  toolCallPass: boolean;
  ttftMs: number | null;
  totalTimeMs: number;
  tokens: {
    input: number;
    output: number;
    total: number;
  };
  estimatedNeurons: number;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  toolCallCheck: ToolBenchmarkResult | null;
  cases: BenchmarkCaseResult[];
}

export interface WorkerBenchmarkReport {
  restaurantId: string;
  menuSnapshotId: string;
  currentConfigLlmModel: string;
  ranAt: string;
  budget: {
    dailyNeuronBudget: number;
    neuronsUsedBefore: number;
    neuronsUsedThisRun: number;
    neuronsUsedAfter: number;
    stoppedByBudgetGuard: boolean;
  };
  models: ModelBenchmarkSummary[];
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

function estimateLlmCaseNeurons(inputTokens: number, outputTokens: number, explicit?: number): number {
  if (explicit !== undefined && explicit >= 0) return Math.ceil(explicit);
  return Math.ceil(
    (Math.max(0, inputTokens) / 1000) * DEFAULT_LLM_NEURONS_PER_1K_IN +
      (Math.max(0, outputTokens) / 1000) * DEFAULT_LLM_NEURONS_PER_1K_OUT
  );
}

async function runSingleMenuQaCase(
  adapter: LlmAdapter,
  model: string,
  restaurant: Pick<Restaurant, "name" | "timezone" | "prepMinutes" | "hours" | "holidayHours">,
  menu: MenuSnapshotV1,
  c: BenchmarkCase
): Promise<BenchmarkCaseResult> {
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
      timeoutMs: 6000,
    });
    const latencyMs = Math.max(0, Date.now() - started);
    const lower = res.text.toLowerCase();
    const passedChecks =
      res.text.length > 0 &&
      c.mustMentionAny.some((kw) => lower.includes(kw.toLowerCase()));
    const estimatedNeurons = estimateLlmCaseNeurons(
      res.usage.inputTokens,
      res.usage.outputTokens,
      res.usage.estimatedNeurons
    );

    return {
      caseId: c.id,
      model,
      latencyMs,
      ttftMs: res.usage.ttftMs ?? latencyMs,
      inputTokens: res.usage.inputTokens,
      outputTokens: res.usage.outputTokens,
      estimatedNeurons,
      passedChecks,
      responseText: res.text,
    };
  } catch (err) {
    return {
      caseId: c.id,
      model,
      latencyMs: Math.max(0, Date.now() - started),
      ttftMs: null,
      inputTokens: 0,
      outputTokens: 0,
      estimatedNeurons: 0,
      passedChecks: false,
      responseText: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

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
      results.push(await runSingleMenuQaCase(adapter, model, restaurant, menu, c));
    }
  }

  return results;
}

/**
 * Runs the budget-guarded Week 1 LLM benchmark across candidate models through the Worker's
 * own AI binding, measuring Menu Q&A accuracy, tool-call pass, TTFT, total time, tokens,
 * and estimated neurons.
 */
export async function runBudgetGuardedWorkerBenchmark(params: {
  adapter: LlmAdapter;
  candidateModels: string[];
  restaurant: Restaurant;
  menuSnapshotId: string;
  menu: MenuSnapshotV1;
  currentConfigLlmModel: string;
  dailyNeuronBudget: number;
  neuronsUsedBefore: number;
  includeToolCallCheck?: boolean;
  nowIso?: string;
}): Promise<WorkerBenchmarkReport> {
  const ranAt = params.nowIso ?? new Date().toISOString();
  const includeTool = params.includeToolCallCheck !== false;
  let neuronsUsedThisRun = 0;
  let stoppedByBudgetGuard = false;
  const models: ModelBenchmarkSummary[] = [];

  for (const model of params.candidateModels) {
    if (params.neuronsUsedBefore + neuronsUsedThisRun >= params.dailyNeuronBudget) {
      stoppedByBudgetGuard = true;
      break;
    }

    const modelStartedAt = Date.now();
    const caseResults: BenchmarkCaseResult[] = [];
    let modelInputTokens = 0;
    let modelOutputTokens = 0;
    let modelNeurons = 0;

    for (const c of PHASE1_MENU_QA_BENCHMARK_CASES) {
      if (params.neuronsUsedBefore + neuronsUsedThisRun >= params.dailyNeuronBudget) {
        stoppedByBudgetGuard = true;
        break;
      }
      const caseResult = await runSingleMenuQaCase(
        params.adapter,
        model,
        params.restaurant,
        params.menu,
        c
      );
      caseResults.push(caseResult);
      modelInputTokens += caseResult.inputTokens;
      modelOutputTokens += caseResult.outputTokens;
      modelNeurons += caseResult.estimatedNeurons;
      neuronsUsedThisRun += caseResult.estimatedNeurons;
    }

    let toolCallCheck: ToolBenchmarkResult | null = null;
    if (
      includeTool &&
      !stoppedByBudgetGuard &&
      params.neuronsUsedBefore + neuronsUsedThisRun < params.dailyNeuronBudget
    ) {
      const started = Date.now();
      try {
        const res = await params.adapter.respond(
          [
            {
              role: "system",
              content: `You are the phone ordering assistant for ${params.restaurant.name}. Always call the add_item tool when the caller orders a menu item.`,
            },
            {
              role: "user",
              content: "I'd like to order a small Wood-Fired Margherita Pizza for pickup please.",
            },
          ],
          ORDER_TOOL_DEFINITIONS,
          { model, temperature: 0.1, maxTokens: 160, timeoutMs: 6000 }
        );
        const latencyMs = Math.max(0, Date.now() - started);
        const est = estimateLlmCaseNeurons(
          res.usage.inputTokens,
          res.usage.outputTokens,
          res.usage.estimatedNeurons
        );
        toolCallCheck = {
          passed: res.toolCalls.some((tc) => tc.name === "add_item"),
          latencyMs,
          ttftMs: res.usage.ttftMs ?? latencyMs,
          inputTokens: res.usage.inputTokens,
          outputTokens: res.usage.outputTokens,
          estimatedNeurons: est,
          toolNames: res.toolCalls.map((tc) => tc.name),
        };
        modelInputTokens += res.usage.inputTokens;
        modelOutputTokens += res.usage.outputTokens;
        modelNeurons += est;
        neuronsUsedThisRun += est;
      } catch (err) {
        toolCallCheck = {
          passed: false,
          latencyMs: Math.max(0, Date.now() - started),
          ttftMs: null,
          inputTokens: 0,
          outputTokens: 0,
          estimatedNeurons: 0,
          toolNames: [],
          error: err instanceof Error ? err.message : String(err),
        };
      }
    } else if (includeTool) {
      stoppedByBudgetGuard = true;
    }

    const totalTimeMs = Math.max(0, Date.now() - modelStartedAt);
    const latencies = [
      ...caseResults.filter((r) => !r.error).map((r) => r.latencyMs),
      ...(toolCallCheck && !toolCallCheck.error ? [toolCallCheck.latencyMs] : []),
    ];
    const ttfts = [
      ...caseResults.map((r) => r.ttftMs).filter((v): v is number => v !== null),
      ...(toolCallCheck && toolCallCheck.ttftMs !== null ? [toolCallCheck.ttftMs] : []),
    ];

    models.push({
      model,
      correctAnswers: caseResults.filter((r) => r.passedChecks).length,
      totalQuestions: PHASE1_MENU_QA_BENCHMARK_CASES.length,
      toolCallPass: toolCallCheck?.passed ?? false,
      ttftMs:
        ttfts.length > 0
          ? Math.round(ttfts.reduce((a, b) => a + b, 0) / ttfts.length)
          : null,
      totalTimeMs,
      tokens: {
        input: modelInputTokens,
        output: modelOutputTokens,
        total: modelInputTokens + modelOutputTokens,
      },
      estimatedNeurons: modelNeurons,
      avgLatencyMs:
        latencies.length > 0
          ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
          : null,
      p50LatencyMs: percentile(latencies, 50),
      p95LatencyMs: percentile(latencies, 95),
      toolCallCheck,
      cases: caseResults,
    });
  }

  return {
    restaurantId: params.restaurant.id,
    menuSnapshotId: params.menuSnapshotId,
    currentConfigLlmModel: params.currentConfigLlmModel,
    ranAt,
    budget: {
      dailyNeuronBudget: params.dailyNeuronBudget,
      neuronsUsedBefore: params.neuronsUsedBefore,
      neuronsUsedThisRun,
      neuronsUsedAfter: params.neuronsUsedBefore + neuronsUsedThisRun,
      stoppedByBudgetGuard,
    },
    models,
  };
}
