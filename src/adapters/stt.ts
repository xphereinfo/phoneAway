/**
 * Speech-to-text adapter boundary (Section 6.2, Table 10).
 * Today: Deepgram Flux on Workers AI (`@cf/deepgram/flux`) with built-in turn detection.
 * Later: Deepgram direct or another streaming recogniser.
 */

export interface SttOpenOptions {
  model: string;
  sampleRate: 8000 | 16000;
  encoding: "linear16";
  eotThreshold?: number;
  eagerEotThreshold?: number;
  eotTimeoutMs?: number;
  /** Menu item names and spoken nicknames for keyterm boosting (Section 10, 17). */
  keyterms?: string[];
}

export type SttEvent =
  | { type: "turnStart"; text?: string; timestampMs: number }
  | { type: "interim"; text: string; timestampMs: number }
  | {
      type: "eagerEnd";
      text: string;
      /** Turn-end detection confidence (e.g. Flux `end_of_turn_confidence`), NOT word recognition quality. */
      confidence: number;
      /** Optional speech recognition quality score when provided by the STT engine (e.g. mean word confidence). */
      transcriptConfidence?: number;
      timestampMs: number;
    }
  | { type: "turnResumed"; timestampMs: number }
  | {
      type: "turnEnd";
      text: string;
      /** Turn-end detection confidence (e.g. Flux `end_of_turn_confidence`), NOT word recognition quality. */
      confidence: number;
      /** Optional speech recognition quality score when provided by the STT engine (e.g. mean word confidence). */
      transcriptConfidence?: number;
      timestampMs: number;
    }
  | { type: "error"; error: Error; code?: string }
  | { type: "close"; reason?: string };

export type SttEventListener = (event: SttEvent) => void;

export interface SttSession {
  /** Send 16-bit signed linear PCM audio bytes to the streaming recogniser. */
  sendAudio(pcm16Bytes: Uint8Array): void;

  /** Subscribe to normalized turn/transcript events. */
  onEvent(listener: SttEventListener): () => void;

  /** Total audio seconds sent to this session (for Flux neuron accounting: 700/min). */
  getAudioSeconds(): number;

  /** Close the streaming session cleanly. */
  close(): Promise<void>;
}

export interface SttAdapter {
  readonly name: string;
  open(options: SttOpenOptions): Promise<SttSession>;
}
