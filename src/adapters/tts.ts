/**
 * Text-to-speech adapter boundary (Section 6.2, Table 10).
 * Today: Deepgram Aura-2 (`@cf/deepgram/aura-2-en`) on Workers AI, outputting 8 kHz mu-law
 * directly for Twilio Media Streams. Aura-1 (`@cf/deepgram/aura-1`) supported for cheap runs.
 * Fallback Option D: swap to a premium voice provider behind this interface.
 */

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
}

export interface TtsAdapter {
  readonly name: string;
  speak(text: string, options: TtsSpeakOptions): Promise<TtsResult>;
}
