/**
 * Language model adapter boundary (Section 6.2, Table 10).
 * The active Workers AI model is selected by the Week 1 benchmark and configured
 * via runtime config — never locked in at the code level (PA-004).
 */

export type LlmRole = "system" | "user" | "assistant" | "tool";

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /**
   * Gemini 3 thought signature that must be echoed with the original functionCall
   * part on the next generateContent request. Other providers ignore this field.
   */
  thoughtSignature?: string;
  /**
   * Raw Gemini `functionCall` response part (including `thoughtSignature`) so the
   * next request can replay it without stripping provider-only fields.
   */
  geminiFunctionCallPart?: Record<string, unknown>;
}

export interface LlmMessage {
  role: LlmRole;
  content: string;
  toolCallId?: string;
  toolCalls?: LlmToolCall[];
}

export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmRespondOptions {
  model: string;
  stream?: boolean;
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Included on provider/fallback log lines. Never a secret. */
  restaurantId?: string;
  callId?: string;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  /** Time to first token in milliseconds (if measured). */
  ttftMs?: number;
  /** Estimated Workers AI neurons consumed by this call (if known). */
  estimatedNeurons?: number;
}

export interface LlmResponse {
  text: string;
  toolCalls: LlmToolCall[];
  usage: LlmUsage;
  model: string;
  /** Which provider produced this response. */
  provider?: string;
  /** True when the primary provider failed and Workers AI answered the turn. */
  fallbackUsed?: boolean;
}

export interface LlmStreamChunk {
  type: "token" | "tool_call" | "done";
  token?: string;
  toolCall?: LlmToolCall;
  usage?: LlmUsage;
}

export interface LlmAdapter {
  readonly name: string;
  respond(
    messages: LlmMessage[],
    tools: LlmToolDefinition[],
    options: LlmRespondOptions
  ): Promise<LlmResponse>;
}
