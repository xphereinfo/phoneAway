import type { SttAdapter, SttEvent, SttEventListener, SttOpenOptions, SttSession } from "./stt.js";

/**
 * Minimal runtime interface for Workers AI WebSocket execution so FluxSttAdapter
 * stays decoupled from Cloudflare runtime globals during unit tests.
 */
export interface WorkersAiRunner {
  run(
    model: string,
    inputs: Record<string, unknown>,
    options?: Record<string, unknown>
  ): Promise<unknown>;
}

/**
 * Normalizes a raw JSON message from Deepgram Flux (`@cf/deepgram/flux`) into a
 * provider-neutral `SttEvent`.
 */
export function parseFluxMessage(raw: string, nowMs = Date.now()): SttEvent | null {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }

  const eventType = String(msg["event"] ?? msg["type"] ?? "");
  const transcript = typeof msg["transcript"] === "string" ? msg["transcript"].trim() : "";
  const confidence =
    typeof msg["end_of_turn_confidence"] === "number"
      ? msg["end_of_turn_confidence"]
      : typeof msg["confidence"] === "number"
        ? msg["confidence"]
        : 0.9;

  // I-10: Extract genuine speech recognition quality separately from Flux `end_of_turn_confidence`.
  // A low `end_of_turn_confidence` only means the caller paused or hit `eot_timeout_ms`, NOT bad audio.
  let transcriptConfidence: number | undefined;
  if (Array.isArray(msg["words"]) && msg["words"].length > 0) {
    const scores = (msg["words"] as Array<Record<string, unknown>>)
      .map((w) => (w && typeof w === "object" && typeof w["confidence"] === "number" ? w["confidence"] : null))
      .filter((n): n is number => n !== null);
    if (scores.length > 0) {
      transcriptConfidence = scores.reduce((sum, n) => sum + n, 0) / scores.length;
    }
  } else if (typeof msg["transcript_confidence"] === "number") {
    transcriptConfidence = msg["transcript_confidence"];
  } else if (typeof msg["confidence"] === "number" && typeof msg["end_of_turn_confidence"] !== "number") {
    transcriptConfidence = msg["confidence"];
  }

  switch (eventType) {
    case "StartOfTurn":
      return transcript
        ? { type: "turnStart", text: transcript, timestampMs: nowMs }
        : { type: "turnStart", timestampMs: nowMs };
    case "Update":
      return transcript ? { type: "interim", text: transcript, timestampMs: nowMs } : null;
    case "EagerEndOfTurn":
      return {
        type: "eagerEnd",
        text: transcript,
        confidence,
        ...(transcriptConfidence !== undefined ? { transcriptConfidence } : {}),
        timestampMs: nowMs,
      };
    case "TurnResumed":
      return { type: "turnResumed", timestampMs: nowMs };
    case "EndOfTurn":
      return {
        type: "turnEnd",
        text: transcript,
        confidence,
        ...(transcriptConfidence !== undefined ? { transcriptConfidence } : {}),
        timestampMs: nowMs,
      };
    case "Error":
      return {
        type: "error",
        error: new Error(String(msg["description"] ?? msg["message"] ?? "Flux STT error")),
        code: typeof msg["code"] === "string" ? msg["code"] : undefined,
      };
    default:
      return null;
  }
}

class FluxSttSession implements SttSession {
  private readonly listeners = new Set<SttEventListener>();
  private audioBytesSent = 0;
  private closed = false;

  constructor(
    private readonly ws: WebSocket,
    private readonly sampleRate: 8000 | 16000
  ) {
    // Cloudflare Workers WebSockets returned from AI.run require accept() when available
    if (typeof (ws as unknown as { accept?: () => void }).accept === "function") {
      (ws as unknown as { accept: () => void }).accept();
    }

    ws.addEventListener("message", (evt) => {
      if (typeof evt.data !== "string") return;
      const parsed = parseFluxMessage(evt.data);
      if (parsed) {
        this.emit(parsed);
      }
    });

    ws.addEventListener("error", () => {
      this.emit({ type: "error", error: new Error("Flux WebSocket error") });
    });

    ws.addEventListener("close", (evt) => {
      this.closed = true;
      this.emit({ type: "close", reason: evt.reason || undefined });
    });
  }

  private emit(event: SttEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  sendAudio(pcm16Bytes: Uint8Array): void {
    if (this.closed || pcm16Bytes.byteLength === 0) return;
    this.audioBytesSent += pcm16Bytes.byteLength;
    this.ws.send(pcm16Bytes);
  }

  onEvent(listener: SttEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getAudioSeconds(): number {
    // 16-bit linear PCM = 2 bytes per sample
    return this.audioBytesSent / (this.sampleRate * 2);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close(1000, "call_ended");
    } catch {
      // ignore close errors on already-closed socket
    }
  }
}

/**
 * Deepgram Flux STT adapter on Cloudflare Workers AI (`@cf/deepgram/flux`).
 * Supports `linear16` audio, turn-detection thresholds, and menu keyterm prompting (Section 6.1, 17).
 */
export class FluxSttAdapter implements SttAdapter {
  readonly name = "workers-ai-flux";

  constructor(private readonly ai: WorkersAiRunner) {}

  async open(options: SttOpenOptions): Promise<SttSession> {
    const params: Record<string, unknown> = {
      encoding: options.encoding,
      sample_rate: String(options.sampleRate),
      eot_threshold: String(options.eotThreshold ?? 0.7),
      eot_timeout_ms: String(options.eotTimeoutMs ?? 5000),
    };

    if (options.eagerEotThreshold !== undefined) {
      params["eager_eot_threshold"] = String(options.eagerEotThreshold);
    }
    if (options.keyterms && options.keyterms.length > 0) {
      // Menu names fill the first 50. Common first names follow, up to 70.
      // `keyterm` is already a Flux session parameter (Workers AI model docs). No secret,
      // binding, or wrangler change is required for these to be sent. If the binding
      // silently keeps only 50, the menu names stay and the names are what get dropped.
      params["keyterm"] = options.keyterms.slice(0, 70);
    }

    const res = (await this.ai.run(options.model, params, { websocket: true })) as Response & {
      webSocket?: WebSocket;
    };

    if (!res || !res.webSocket) {
      throw new Error(`Workers AI Flux did not return a WebSocket for model ${options.model}`);
    }

    return new FluxSttSession(res.webSocket, options.sampleRate);
  }
}
