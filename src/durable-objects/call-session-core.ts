import type { LlmAdapter, LlmMessage } from "../adapters/llm.js";
import type { ActiveMenuSnapshot, MenuSourceAdapter } from "../adapters/menu-source.js";
import type { SttAdapter, SttEvent, SttSession } from "../adapters/stt.js";
import type { StreamSocketWriter, TelephonyAdapter } from "../adapters/telephony.js";
import type { TtsAdapter } from "../adapters/tts.js";
import { WorkersAiQuotaError } from "../adapters/workers-ai-llm.js";
import {
  chunkMulawFrames,
  mulawDurationSeconds,
  mulawToFluxPcmBytes,
} from "../audio/mulaw.js";
import { buildMenuQaSystemPrompt, extractFluxKeyterms } from "../menu/menu-search.js";
import { buildGreetingText, CACHED_LINES } from "../menu/spoken-format.js";
import {
  computeRetentionUntil,
  containsCardLikeDigits,
  redactCardNumbers,
} from "../security/privacy.js";
import type { CallStore } from "../storage/call-store.js";
import {
  CallMetricsCollector,
  logStructured,
  type CallMetricsSummary,
} from "../telemetry/metrics.js";
import type { CallOutcome, Restaurant } from "../types/domain.js";
import type { RuntimeConfig } from "../types/env.js";
import { splitIntoSentences } from "../voice/sentence-splitter.js";

export interface CallSessionDeps {
  telephony: TelephonyAdapter;
  stt: SttAdapter;
  llm: LlmAdapter;
  tts: TtsAdapter;
  menuSource: MenuSourceAdapter;
  store: CallStore;
  config: RuntimeConfig;
  nowMs?: () => number;
}

export interface CallSessionContext {
  callId: string;
  providerCallId: string;
  restaurant: Restaurant;
}

const HUMAN_TRANSFER_REGEX =
  /\b(talk to a person|speak to a person|human|representative|real person|manager|staff|someone there)\b/i;

/**
 * Pure, testable core for the per-call `CallSession` Durable Object (Phase 1).
 * Orchestrates:
 * - Twilio Media Streams WebSocket events (`start`, `media`, `mark`, `stop`)
 * - 8 kHz mu-law -> linear16 PCM conversion to Deepgram Flux
 * - Pre-rendered/cached greeting with recording notice + automated-assistant line (D8)
 * - Simple menu & hours Q&A behind the config-driven LLM adapter
 * - Sentence-chunked Aura-2 8 kHz mu-law playback + barge-in clear
 * - Latency (p50/p95) and neuron telemetry logging & D1 persistence
 */
export class CallSessionCore {
  private socket: StreamSocketWriter | null = null;
  private streamSid: string | null = null;
  private activeMenu: ActiveMenuSnapshot | null = null;
  private sttSession: SttSession | null = null;
  private unsubscribeStt: (() => void) | null = null;

  private readonly metrics: CallMetricsCollector;
  private readonly history: LlmMessage[] = [];
  private readonly nowMs: () => number;

  private startedAtMs = 0;
  private turnSeq = 0;
  private isSpeaking = false;
  private currentTurnAbort: AbortController | null = null;
  private pendingTurnPromise: Promise<void> = Promise.resolve();
  private outcome: CallOutcome = "question";
  private transferReason: string | null = null;
  private finalized = false;
  private lastMarkName: string | null = null;

  constructor(
    private readonly ctx: CallSessionContext,
    private readonly deps: CallSessionDeps
  ) {
    this.metrics = new CallMetricsCollector(deps.config.ttsModel);
    this.nowMs = deps.nowMs ?? (() => Date.now());
  }

  /**
   * Attaches the telephony WebSocket. Enforces at most one active stream per call (Section 10).
   */
  attachSocket(socket: StreamSocketWriter): boolean {
    if (this.socket !== null) {
      return false;
    }
    this.socket = socket;
    this.startedAtMs = this.nowMs();
    return true;
  }

  getLastMarkName(): string | null {
    return this.lastMarkName;
  }

  getOutcome(): CallOutcome {
    return this.outcome;
  }

  /**
   * Processes an inbound raw text message from the telephony WebSocket.
   */
  async handleRawStreamMessage(raw: string): Promise<void> {
    const evt = this.deps.telephony.parseStreamMessage(raw);
    if (!evt) return;

    switch (evt.type) {
      case "connected":
        logStructured("info", "stream.connected", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
        });
        break;

      case "start":
        this.streamSid = evt.streamSid;
        await this.onStreamStart();
        break;

      case "media":
        if (evt.track === "inbound" && evt.mulawPayload.byteLength > 0) {
          this.onInboundMulawAudio(evt.mulawPayload);
        }
        break;

      case "mark":
        this.lastMarkName = evt.name;
        if (evt.name.endsWith(":end")) {
          this.isSpeaking = false;
        }
        break;

      case "stop":
        await this.finalize("stream_stop");
        break;

      case "dtmf":
        break;
    }
  }

  /**
   * Step 5: Load active menu snapshot, open Flux STT session with menu keyterms,
   * and immediately play the cached/synthesized greeting with recording + automated-assistant notice.
   */
  private async onStreamStart(): Promise<void> {
    const { restaurant, callId } = this.ctx;

    this.activeMenu = await this.deps.menuSource.activeSnapshot(restaurant.id);
    const keyterms = this.activeMenu ? extractFluxKeyterms(this.activeMenu.menu, 50) : [];

    try {
      this.sttSession = await this.deps.stt.open({
        model: this.deps.config.sttModel,
        sampleRate: this.deps.config.sttSampleRate,
        encoding: "linear16",
        eotThreshold: this.deps.config.fluxEotThreshold,
        eagerEotThreshold: this.deps.config.fluxEagerEotThreshold,
        eotTimeoutMs: this.deps.config.fluxEotTimeoutMs,
        keyterms,
      });

      this.unsubscribeStt = this.sttSession.onEvent((event) => {
        this.onSttEvent(event);
      });
    } catch (err) {
      logStructured("error", "stt.open_failed", {
        restaurantId: restaurant.id,
        callId,
        error: err instanceof Error ? err.message : String(err),
      });
      this.outcome = "error";
    }

    await this.playGreeting();
  }

  private async playGreeting(): Promise<void> {
    const greetingText = buildGreetingText(this.ctx.restaurant.name);
    const cacheKey = `${this.ctx.restaurant.id}:greeting:${this.deps.config.ttsModel}:${this.deps.config.ttsVoice}:v1`;
    const startedMs = this.nowMs() - this.startedAtMs;

    let audio = await this.deps.store.getCachedGreetingAudio(cacheKey);
    if (!audio) {
      try {
        const synthesized = await this.deps.tts.speak(greetingText, {
          model: this.deps.config.ttsModel,
          voice: this.deps.config.ttsVoice,
          format: "mulaw",
          rate: 8000,
        });
        audio = synthesized.audio;
        this.metrics.addTtsChars(synthesized.characters);
        if (audio.byteLength > 0) {
          await this.deps.store.putCachedGreetingAudio(cacheKey, audio);
        }
      } catch (err) {
        logStructured("error", "tts.greeting_failed", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
    }

    const seq = this.turnSeq++;
    this.sendMulawAudio(audio, `greeting:${seq}:end`);

    await this.deps.store.recordCallTurn({
      id: crypto.randomUUID(),
      callId: this.ctx.callId,
      restaurantId: this.ctx.restaurant.id,
      seq,
      speaker: "agent",
      textRedacted: greetingText,
      startedMs: Math.max(0, startedMs),
      endedMs: Math.max(0, this.nowMs() - this.startedAtMs),
      eotConfidence: null,
      eagerUsed: false,
      interrupted: false,
      heardUntilMs: null,
      responseLatencyMs: Math.max(0, this.nowMs() - this.startedAtMs),
      toolCalls: null,
      createdAt: new Date(this.nowMs()).toISOString(),
    });

    this.history.push({ role: "assistant", content: greetingText });
  }

  /**
   * Step 6: Convert inbound 8 kHz mu-law to linear16 PCM (8 kHz or 16 kHz) and send to Flux.
   */
  private onInboundMulawAudio(mulawPayload: Uint8Array): void {
    this.metrics.addSttAudioSeconds(mulawDurationSeconds(mulawPayload.byteLength));
    if (!this.sttSession) return;

    const pcmBytes = mulawToFluxPcmBytes(mulawPayload, this.deps.config.sttSampleRate);
    this.sttSession.sendAudio(pcmBytes);
  }

  /**
   * Handles Flux STT events (`turnStart` barge-in, `turnEnd` Q&A response, `error`).
   */
  private onSttEvent(event: SttEvent): void {
    if (event.type === "turnStart") {
      if (this.isSpeaking && this.socket && this.streamSid) {
        // Step 9: Barge-in — clear Twilio's buffer and abort active synthesis
        this.deps.telephony.clearAudio(this.socket, this.streamSid);
        this.isSpeaking = false;
        this.currentTurnAbort?.abort();
        this.metrics.recordBargeIn(false);

        logStructured("info", "call.barge_in", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
        });
      }
      return;
    }

    if (event.type === "turnEnd") {
      const text = event.text.trim();
      if (!text) return;

      // Serialize turn processing to avoid overlapping replies
      this.pendingTurnPromise = this.pendingTurnPromise.then(() =>
        this.handleCallerTurn(text, event.confidence, event.timestampMs)
      );
      return;
    }

    if (event.type === "error") {
      logStructured("error", "stt.error", {
        restaurantId: this.ctx.restaurant.id,
        callId: this.ctx.callId,
        error: event.error.message,
        code: event.code,
      });
    }
  }

  /**
   * Wait for any queued turn handling to finish (used by tests and clean shutdown).
   */
  async flushPendingTurns(): Promise<void> {
    await this.pendingTurnPromise;
  }

  /**
   * Step 7 & 8: Handle a completed caller utterance with menu Q&A, card redaction,
   * transfer detection, sentence-chunked Aura-2 playback, and latency/neuron logging.
   */
  private async handleCallerTurn(
    rawText: string,
    confidence: number,
    callerEotMs: number
  ): Promise<void> {
    if (this.finalized) return;

    const hasCardDigits = containsCardLikeDigits(rawText);
    const redactedText = redactCardNumbers(rawText);
    const callerSeq = this.turnSeq++;
    const now = this.nowMs();

    const turnStartedMs = Math.max(0, callerEotMs - this.startedAtMs);
    const turnEndedMs = Math.max(turnStartedMs, now - this.startedAtMs);

    await this.deps.store.recordCallTurn({
      id: crypto.randomUUID(),
      callId: this.ctx.callId,
      restaurantId: this.ctx.restaurant.id,
      seq: callerSeq,
      speaker: "caller",
      textRedacted: redactedText,
      startedMs: turnStartedMs,
      endedMs: turnEndedMs,
      eotConfidence: confidence,
      eagerUsed: false,
      interrupted: false,
      heardUntilMs: null,
      responseLatencyMs: null,
      toolCalls: null,
      createdAt: new Date(now).toISOString(),
    });

    const abortController = new AbortController();
    this.currentTurnAbort = abortController;

    // Policy fast-path 1: Caller starts reading a card number (Section 9 & 10)
    if (hasCardDigits) {
      const refusal =
        "Please don't share your card number over the phone. All orders are pay at pickup, so I haven't saved those digits. How else can I help?";
      await this.speakAgentReply(refusal, callerEotMs, now, abortController.signal);
      return;
    }

    // Policy fast-path 2: Caller asks for a human / manager (Section 9 & 10)
    if (HUMAN_TRANSFER_REGEX.test(redactedText)) {
      this.outcome = "transfer";
      this.transferReason = "caller_requested_human";
      await this.speakAgentReply(CACHED_LINES.transferring, callerEotMs, now, abortController.signal);
      // Close stream so Twilio invokes action URL -> <Dial> (Section 7 Step 12)
      this.socket?.close(1000, "transfer");
      return;
    }

    const llmStartMs = this.nowMs();
    let replyText = "";

    try {
      const recentHistory = this.history.slice(-6);
      const messages: LlmMessage[] = [];

      if (this.activeMenu) {
        const { systemPrompt } = buildMenuQaSystemPrompt(
          this.ctx.restaurant,
          this.activeMenu.menu,
          redactedText,
          new Date(llmStartMs)
        );
        messages.push({ role: "system", content: systemPrompt });
      } else {
        messages.push({
          role: "system",
          content: `You are the phone assistant for ${this.ctx.restaurant.name}. The menu is temporarily unavailable; apologize briefly and offer to transfer to staff.`,
        });
      }

      messages.push(...recentHistory, { role: "user", content: redactedText });

      const llmRes = await this.deps.llm.respond(messages, [], {
        model: this.deps.config.llmModel,
        temperature: 0.3,
        maxTokens: 160,
        timeoutMs: 1500,
        signal: abortController.signal,
      });

      this.metrics.addLlmUsage(
        llmRes.usage.inputTokens,
        llmRes.usage.outputTokens,
        llmRes.usage.estimatedNeurons
      );
      replyText = llmRes.text;
    } catch (err) {
      if (abortController.signal.aborted) return;

      if (err instanceof WorkersAiQuotaError) {
        this.outcome = this.ctx.restaurant.transferE164 ? "transfer" : "error";
        this.transferReason = "workers_ai_quota_exhausted";
        replyText = this.ctx.restaurant.transferE164
          ? CACHED_LINES.quotaFallback
          : CACHED_LINES.quotaFallbackNoTransfer;
      } else {
        logStructured("error", "llm.turn_failed", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          error: err instanceof Error ? err.message : String(err),
        });
        replyText = "Sorry, I had a quick hiccup. Could you repeat that for me?";
      }
    }

    if (!replyText || abortController.signal.aborted) return;

    this.history.push({ role: "user", content: redactedText });
    this.history.push({ role: "assistant", content: replyText });

    await this.speakAgentReply(replyText, callerEotMs, llmStartMs, abortController.signal);
  }

  /**
   * Splits agent reply at sentence boundaries and streams each sentence via Aura-2 8 kHz mu-law.
   */
  private async speakAgentReply(
    replyText: string,
    callerEotMs: number,
    llmStartMs: number,
    signal: AbortSignal
  ): Promise<void> {
    const sentences = splitIntoSentences(replyText);
    if (sentences.length === 0) return;

    const agentSeq = this.turnSeq++;
    const turnStartedMs = Math.max(0, this.nowMs() - this.startedAtMs);
    let firstAudioSentMs: number | null = null;
    let interrupted = false;

    for (let i = 0; i < sentences.length; i++) {
      if (signal.aborted) {
        interrupted = true;
        break;
      }

      const sentence = sentences[i]!;
      const isLast = i === sentences.length - 1;
      const markName = `turn:${agentSeq}:s${i}${isLast ? ":end" : ""}`;

      try {
        const ttsRes = await this.deps.tts.speak(sentence, {
          model: this.deps.config.ttsModel,
          voice: this.deps.config.ttsVoice,
          format: "mulaw",
          rate: 8000,
          signal,
        });
        if (signal.aborted) {
          interrupted = true;
          break;
        }

        this.metrics.addTtsChars(ttsRes.characters);
        if (firstAudioSentMs === null) {
          firstAudioSentMs = this.nowMs();
        }
        this.sendMulawAudio(ttsRes.audio, markName);
      } catch (err) {
        if (signal.aborted) {
          interrupted = true;
          break;
        }
        logStructured("error", "tts.sentence_failed", {
          restaurantId: this.ctx.restaurant.id,
          callId: this.ctx.callId,
          error: err instanceof Error ? err.message : String(err),
        });
        break;
      }
    }

    const responseLatencyMs =
      firstAudioSentMs !== null ? Math.max(0, firstAudioSentMs - callerEotMs) : null;

    if (responseLatencyMs !== null && firstAudioSentMs !== null) {
      this.metrics.recordTurnLatency({
        turnSeq: agentSeq,
        callerEotMs,
        llmStartMs,
        firstAudioSentMs,
        responseLatencyMs,
      });

      logStructured("info", "turn.completed", {
        restaurantId: this.ctx.restaurant.id,
        callId: this.ctx.callId,
        turn_seq: agentSeq,
        response_latency_ms: responseLatencyMs,
        interrupted,
      });
    }

    await this.deps.store.recordCallTurn({
      id: crypto.randomUUID(),
      callId: this.ctx.callId,
      restaurantId: this.ctx.restaurant.id,
      seq: agentSeq,
      speaker: "agent",
      textRedacted: redactCardNumbers(replyText),
      startedMs: turnStartedMs,
      endedMs: Math.max(turnStartedMs, this.nowMs() - this.startedAtMs),
      eotConfidence: null,
      eagerUsed: false,
      interrupted,
      heardUntilMs: null,
      responseLatencyMs,
      toolCalls: null,
      createdAt: new Date(this.nowMs()).toISOString(),
    });
  }

  private sendMulawAudio(audio: Uint8Array, markName: string): void {
    if (!this.socket || !this.streamSid) return;
    this.isSpeaking = true;

    const frames = chunkMulawFrames(audio, 160); // 20 ms per frame at 8 kHz
    for (const frame of frames) {
      this.deps.telephony.sendAudio(this.socket, this.streamSid, frame);
    }
    this.deps.telephony.mark(this.socket, this.streamSid, markName);
  }

  /**
   * Step 13: Clean up STT session, summarize latency & neurons, and persist to D1.
   */
  async finalize(reason: string): Promise<CallMetricsSummary> {
    if (this.finalized) {
      const dur = Math.max(0, Math.round((this.nowMs() - this.startedAtMs) / 1000));
      return this.metrics.summarize(dur);
    }

    this.finalized = true;
    this.currentTurnAbort?.abort();
    await this.pendingTurnPromise.catch(() => {});

    if (this.unsubscribeStt) {
      this.unsubscribeStt();
      this.unsubscribeStt = null;
    }
    if (this.sttSession) {
      await this.sttSession.close();
      this.sttSession = null;
    }

    const endedAtMs = this.nowMs();
    const durationS = Math.max(0, Math.round((endedAtMs - this.startedAtMs) / 1000));
    const endedAt = new Date(endedAtMs).toISOString();
    const utcDate = endedAt.slice(0, 10);
    const retentionUntil = computeRetentionUntil(
      new Date(endedAtMs),
      this.deps.config.retentionDays
    );
    const summary = this.metrics.summarize(durationS);

    await this.deps.store.finalizeCall(this.ctx.callId, this.ctx.restaurant.id, utcDate, {
      endedAt,
      durationS,
      outcome: this.outcome,
      transferReason: this.transferReason,
      menuSnapshotId: this.activeMenu?.snapshotId ?? null,
      retentionUntil,
      metrics: summary,
    });

    logStructured("info", "call.finalized", {
      restaurantId: this.ctx.restaurant.id,
      callId: this.ctx.callId,
      reason,
      outcome: this.outcome,
      duration_s: durationS,
      latency_p50_ms: summary.latencyP50Ms,
      latency_p95_ms: summary.latencyP95Ms,
      neurons_used: summary.totalNeurons,
      est_cost_microusd: summary.estCostMicrousd,
    });

    return summary;
  }
}
