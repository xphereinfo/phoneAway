/**
 * Latency, neuron usage, and cost estimation telemetry (Sections 8, 13, 14).
 *
 * Workers AI pricing rates from Section 14.1 (Table 18, verified 9 Dec 2026):
 * - $0.011 per 1,000 neurons (11 micro-USD per neuron)
 * - Deepgram Flux: 700 neurons per audio minute
 * - Deepgram Aura-2: 2,727.27 neurons per 1,000 characters
 * - Deepgram Aura-1: 1,363.64 neurons per 1,000 characters
 * Twilio inbound voice + Media Streams (Section 14.2):
 * - $0.0085 + $0.0044 = $0.0129 per connected minute (12,900 micro-USD per minute)
 */

export const NEURONS_PER_FLUX_MINUTE = 700;
export const NEURONS_PER_1K_AURA2_CHARS = 2727.27;
export const NEURONS_PER_1K_AURA1_CHARS = 1363.64;
export const MICROUSD_PER_NEURON = 11; // $0.011 / 1,000 neurons
export const TWILIO_INBOUND_STREAM_MICROUSD_PER_MIN = 12_900; // $0.0129/min
/**
 * Cartesia Sonic estimate: 1 credit per character. Pro plan included rate is
 * $0.050 per 1,000 characters (50 micro-USD per character).
 */
export const MICROUSD_PER_CARTESIA_CHAR = 50;

/**
 * Default placeholder LLM neuron rate (input / output per 1k tokens) used only when the
 * LLM adapter does not return provider-measured neurons (until Week 1 benchmark locks model).
 */
export const DEFAULT_LLM_NEURONS_PER_1K_IN = 25;
export const DEFAULT_LLM_NEURONS_PER_1K_OUT = 100;

export interface TurnLatencySample {
  turnSeq: number;
  callerEotMs: number;
  llmStartMs: number;
  llmFirstTokenMs?: number;
  ttsStartMs?: number;
  firstAudioSentMs: number;
  responseLatencyMs: number;
}

export interface CallMetricsSummary {
  turnCount: number;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  sttMinutes: number;
  ttsChars: number;
  cartesiaTtsChars: number;
  llmInputTokens: number;
  llmOutputTokens: number;
  bargeIns: number;
  falseBargeIns: number;
  sttNeurons: number;
  ttsNeurons: number;
  llmNeurons: number;
  totalNeurons: number;
  cartesiaEstCostMicrousd: number;
  estCostMicrousd: number;
}

/**
 * Computes nearest-rank percentile (e.g. 50 for median, 95 for p95) on an array of numbers.
 */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return Math.round(sorted[idx]!);
}

/**
 * Estimates Workers AI neurons for TTS characters based on the active model (Aura-2 vs Aura-1).
 * Cartesia / non-Aura models return 0 so Workers AI TTS neurons are counted only when Aura runs.
 */
export function estimateTtsNeurons(chars: number, ttsModel: string): number {
  if (chars <= 0) return 0;
  if (!ttsModel.includes("aura")) return 0;
  const rate = ttsModel.includes("aura-1")
    ? NEURONS_PER_1K_AURA1_CHARS
    : NEURONS_PER_1K_AURA2_CHARS;
  return Math.ceil((chars / 1000) * rate);
}

/** Estimated Cartesia Sonic cost in micro-USD (1 credit/char at the Pro included rate). */
export function estimateCartesiaTtsCostMicrousd(chars: number): number {
  if (chars <= 0) return 0;
  return Math.ceil(chars * MICROUSD_PER_CARTESIA_CHAR);
}

/**
 * Estimates Workers AI neurons for Flux audio duration in seconds.
 */
export function estimateFluxNeurons(audioSeconds: number): number {
  if (audioSeconds <= 0) return 0;
  return Math.ceil((audioSeconds / 60) * NEURONS_PER_FLUX_MINUTE);
}

/**
 * Collects per-call latency, neuron, and cost telemetry for logging and D1 persistence.
 */
export class CallMetricsCollector {
  private readonly latencies: TurnLatencySample[] = [];
  private sttAudioSeconds = 0;
  private ttsChars = 0;
  private workersAiTtsChars = 0;
  private cartesiaTtsChars = 0;
  private llmInputTokens = 0;
  private llmOutputTokens = 0;
  private llmNeuronsExplicit = 0;
  private bargeIns = 0;
  private falseBargeIns = 0;

  constructor(private readonly ttsModel: string) {}

  recordTurnLatency(sample: TurnLatencySample): void {
    this.latencies.push(sample);
  }

  addSttAudioSeconds(seconds: number): void {
    if (seconds > 0) this.sttAudioSeconds += seconds;
  }

  addTtsChars(chars: number, provider: "workers-ai" | "cartesia" = "workers-ai"): void {
    if (chars <= 0) return;
    this.ttsChars += chars;
    if (provider === "cartesia") {
      this.cartesiaTtsChars += chars;
    } else {
      this.workersAiTtsChars += chars;
    }
  }

  addLlmUsage(inputTokens: number, outputTokens: number, explicitNeurons?: number): void {
    this.llmInputTokens += Math.max(0, inputTokens);
    this.llmOutputTokens += Math.max(0, outputTokens);
    if (explicitNeurons !== undefined && explicitNeurons >= 0) {
      this.llmNeuronsExplicit += explicitNeurons;
    } else {
      const est =
        (Math.max(0, inputTokens) / 1000) * DEFAULT_LLM_NEURONS_PER_1K_IN +
        (Math.max(0, outputTokens) / 1000) * DEFAULT_LLM_NEURONS_PER_1K_OUT;
      this.llmNeuronsExplicit += Math.ceil(est);
    }
  }

  recordBargeIn(isFalse = false): void {
    if (isFalse) {
      this.falseBargeIns++;
    } else {
      this.bargeIns++;
    }
  }

  getTurnSamples(): readonly TurnLatencySample[] {
    return this.latencies;
  }

  summarize(callDurationSeconds: number): CallMetricsSummary {
    const responseLatencies = this.latencies.map((l) => l.responseLatencyMs);
    const sttNeurons = estimateFluxNeurons(this.sttAudioSeconds);
    const auraModel = this.ttsModel.includes("aura") ? this.ttsModel : "@cf/deepgram/aura-2-en";
    const ttsNeurons = estimateTtsNeurons(this.workersAiTtsChars, auraModel);
    const llmNeurons = Math.ceil(this.llmNeuronsExplicit);
    const totalNeurons = sttNeurons + ttsNeurons + llmNeurons;

    const aiCostMicrousd = totalNeurons * MICROUSD_PER_NEURON;
    const cartesiaEstCostMicrousd = estimateCartesiaTtsCostMicrousd(this.cartesiaTtsChars);
    const twilioMinutes = Math.max(0, callDurationSeconds) / 60;
    const twilioCostMicrousd = Math.round(twilioMinutes * TWILIO_INBOUND_STREAM_MICROUSD_PER_MIN);

    return {
      turnCount: this.latencies.length,
      latencyP50Ms: percentile(responseLatencies, 50),
      latencyP95Ms: percentile(responseLatencies, 95),
      sttMinutes: Number((this.sttAudioSeconds / 60).toFixed(4)),
      ttsChars: this.ttsChars,
      cartesiaTtsChars: this.cartesiaTtsChars,
      llmInputTokens: this.llmInputTokens,
      llmOutputTokens: this.llmOutputTokens,
      bargeIns: this.bargeIns,
      falseBargeIns: this.falseBargeIns,
      sttNeurons,
      ttsNeurons,
      llmNeurons,
      totalNeurons,
      cartesiaEstCostMicrousd,
      estCostMicrousd: aiCostMicrousd + twilioCostMicrousd + cartesiaEstCostMicrousd,
    };
  }
}

/**
 * Multi-tenant structured JSON logger (Section 6.3: every log line carries restaurant_id).
 */
export function logStructured(
  level: "info" | "warn" | "error",
  event: string,
  fields: { restaurantId: string; callId?: string } & Record<string, unknown>
): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    restaurant_id: fields.restaurantId,
    ...fields,
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
}
