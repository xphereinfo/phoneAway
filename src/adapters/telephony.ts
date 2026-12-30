import type { TelephonyProvider } from "../types/domain.js";

/**
 * Provider-neutral inbound call payload parsed from the telephony webhook.
 * Never rely on `forwardedFrom` to identify the restaurant (Section 7, Step 1).
 */
export interface InboundCallWebhook {
  provider: TelephonyProvider;
  providerCallId: string;
  toE164: string;
  fromE164: string;
  forwardedFromE164: string | null;
  callStatus: string | null;
  rawParams: Record<string, string>;
}

/**
 * Provider-neutral media stream events decoded from the telephony WebSocket.
 */
export type TelephonyStreamEvent =
  | { type: "connected"; protocol?: string; version?: string }
  | {
      type: "start";
      streamSid: string;
      callSid: string;
      customParameters: Record<string, string>;
    }
  | {
      type: "media";
      streamSid: string;
      track: "inbound" | "outbound" | string;
      chunk: string;
      timestampMs: number;
      /** Raw 8 kHz mu-law bytes decoded from base64 */
      mulawPayload: Uint8Array;
    }
  | { type: "mark"; streamSid: string; name: string }
  | { type: "stop"; streamSid: string; callSid: string }
  | { type: "dtmf"; streamSid: string; digit: string };

/**
 * Minimal socket interface for writing frames back to the telephony WebSocket.
 */
export interface StreamSocketWriter {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/**
 * Telephony adapter boundary (Section 6.2, Table 10).
 * Today: Twilio Media Streams. Later: Telnyx or SIP trunk without touching the agent.
 */
export interface TelephonyAdapter {
  readonly provider: TelephonyProvider;

  /** Verify webhook cryptographic signature (e.g. X-Twilio-Signature). */
  verify(request: Request, params: Record<string, string>, authToken: string): Promise<boolean>;

  /** Parse an inbound voice/status/action webhook request. */
  parseInbound(request: Request): Promise<InboundCallWebhook>;

  /** Return TwiML / provider XML that opens a bidirectional audio stream to the CallSession DO. */
  answerWithStream(streamUrl: string, actionUrl: string, customParams?: Record<string, string>): Response;

  /** Return provider response that speaks a short message and hangs up (unknown number, etc.). */
  sayAndHangup(message: string): Response;

  /**
   * Return provider response that plays `prompt` and collects DTMF + speech.
   * `bargeIn` lets the caller press a key while the prompt is still playing.
   */
  gatherSpeechAndDtmf(options: {
    prompt: string;
    actionUrl: string;
    hints?: string;
    timeoutSeconds?: number;
  }): Response;

  /** Return provider response that transfers the caller to `toE164`. */
  transfer(toE164: string, announcement?: string): Response;

  /** Return provider response that cleanly ends the call. */
  hangup(): Response;

  /** Decode an inbound text WebSocket frame from the telephony provider. */
  parseStreamMessage(raw: string): TelephonyStreamEvent | null;

  /** Send a raw 8 kHz mu-law audio frame over the active telephony stream. */
  sendAudio(socket: StreamSocketWriter, streamSid: string, mulawFrame: Uint8Array): void;

  /** Clear any queued outbound audio in the provider buffer (barge-in). */
  clearAudio(socket: StreamSocketWriter, streamSid: string): void;

  /** Send an audio playback marker to track what the caller actually heard. */
  mark(socket: StreamSocketWriter, streamSid: string, name: string): void;
}
