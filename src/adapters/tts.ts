/**
 * Text-to-speech adapter boundary (Section 6.2, Table 10).
 * Default: Deepgram Aura-2 (`@cf/deepgram/aura-2-en`) on Workers AI, outputting 8 kHz mu-law
 * directly for Twilio Media Streams. Aura-1 (`@cf/deepgram/aura-1`) supported for cheap runs.
 * Optional: Cartesia Sonic behind the same interface (`TTS_PROVIDER=cartesia`), with automatic
 * Aura-2 fallback so live calls never drop.
 */

export type TtsProviderId = "workers-ai" | "cartesia";

export interface TtsSpeakOptions {
  model: string;
  voice: string;
  format: "mulaw";
  rate: 8000;
  signal?: AbortSignal;
  /** Optional streaming callback invoked immediately as raw audio chunks arrive (header already stripped). */
  onAudioChunk?: (chunk: Uint8Array) => void;
}

export interface TtsResult {
  /** Raw 8 kHz mu-law audio bytes (no container header, ready for Twilio Media Streams). */
  audio: Uint8Array;
  characters: number;
  /** Time from request start to first audio byte in milliseconds. */
  firstAudioMs: number;
  model: string;
  voice: string;
  /** True when audio chunks were streamed incrementally before EOF. */
  streamed?: boolean;
  /** Provider that actually synthesized this utterance (`workers-ai` after Aura-2 fallback). */
  provider?: TtsProviderId;
  /** True when Cartesia failed and Workers AI Aura-2 synthesized this utterance. */
  fallbackUsed?: boolean;
}

export interface TtsAdapter {
  readonly name: string;
  speak(text: string, options: TtsSpeakOptions): Promise<TtsResult>;
}
