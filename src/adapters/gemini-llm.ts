import type {
  LlmAdapter,
  LlmMessage,
  LlmRespondOptions,
  LlmResponse,
  LlmToolCall,
  LlmToolDefinition,
} from "./llm.js";
import { fetchWithTimeout, LlmHttpError, readErrorSnippet } from "./llm-http.js";
import { extractToolCallsFromText } from "./tool-call-parser.js";
import { normalizeToolArguments } from "./workers-ai-llm.js";

const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";
const GEMINI3_MAX_OUTPUT_TOKENS_FLOOR = 512;
const GEMINI3_DEFAULT_THINKING_LEVEL = "minimal";
const GEMINI_THINKING_LEVELS = new Set(["minimal", "low", "medium", "high"]);

function approximateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function isGemini3Model(model: string): boolean {
  return model.startsWith("gemini-3");
}

function normalizeThinkingLevel(raw: string | undefined): string | undefined {
  const value = raw?.trim().toLowerCase();
  return value && GEMINI_THINKING_LEVELS.has(value) ? value : undefined;
}

function resolveThinkingLevel(model: string, override?: string): string | undefined {
  if (!isGemini3Model(model)) return undefined;
  return (
    normalizeThinkingLevel(override) ??
    normalizeThinkingLevel(typeof process !== "undefined" ? process.env["GEMINI_THINKING_LEVEL"] : undefined) ??
    GEMINI3_DEFAULT_THINKING_LEVEL
  );
}

function resolveMaxOutputTokens(model: string, requested: number | undefined): number {
  const tokens = requested ?? 180;
  return isGemini3Model(model) ? Math.max(tokens, GEMINI3_MAX_OUTPUT_TOKENS_FLOOR) : tokens;
}

function stripSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSchema);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "additionalProperties" || key === "$schema") continue;
    out[key] = stripSchema(child);
  }
  return out;
}

function toolDeclarations(tools: LlmToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: stripSchema(tool.parameters),
  }));
}

function readThoughtSignature(
  part: Record<string, unknown>,
  call?: Record<string, unknown>
): string | undefined {
  const candidates = [
    part["thoughtSignature"],
    part["thought_signature"],
    call?.["thoughtSignature"],
    call?.["thought_signature"],
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function cloneGeminiFunctionCallPart(part: Record<string, unknown>): Record<string, unknown> {
  return structuredClone(part);
}

function geminiFunctionCallPartFromToolCall(call: LlmToolCall): Record<string, unknown> {
  if (call.geminiFunctionCallPart && typeof call.geminiFunctionCallPart === "object") {
    return cloneGeminiFunctionCallPart(call.geminiFunctionCallPart);
  }
  const functionCall: Record<string, unknown> = {
    name: call.name,
    args: call.arguments ?? {},
  };
  const part: Record<string, unknown> = { functionCall };
  if (call.thoughtSignature) part["thoughtSignature"] = call.thoughtSignature;
  return part;
}

function thoughtSignatureOf(call: LlmToolCall): string | undefined {
  if (typeof call.thoughtSignature === "string" && call.thoughtSignature.trim()) {
    return call.thoughtSignature;
  }
  const part = call.geminiFunctionCallPart;
  if (part && typeof part === "object") {
    return readThoughtSignature(part, part["functionCall"] as Record<string, unknown> | undefined);
  }
  return undefined;
}

function isGeminiNativeToolCall(call: LlmToolCall): boolean {
  return Boolean(thoughtSignatureOf(call) || call.geminiFunctionCallPart);
}

function summarizeToolCall(call: LlmToolCall): string {
  return `${call.name}(${JSON.stringify(call.arguments ?? {})})`;
}

function parseToolResponse(content: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Keep the spoken/string result wrapped.
  }
  return { result: content };
}

function toolNameForResult(messages: LlmMessage[], index: number, toolCallId: string | undefined): string {
  return (
    messages
      .slice(0, index)
      .reverse()
      .flatMap((prior) => prior.toolCalls ?? [])
      .find((call) => call.id === toolCallId)?.name ?? "tool_result"
  );
}

/** Exported for unit tests covering Gemini 3 thoughtSignature pass-through. */
export function toGeminiContents(messages: LlmMessage[]): {
  system: string;
  contents: Array<Record<string, unknown>>;
} {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .filter(Boolean)
    .join("\n");
  const contents: Array<Record<string, unknown>> = [];

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === "system") continue;
    if (message.role === "user") {
      contents.push({ role: "user", parts: [{ text: message.content || " " }] });
      continue;
    }
    if (message.role === "assistant") {
      const toolCalls = [...(message.toolCalls ?? [])];
      if (toolCalls.length === 0) {
        const parts: Array<Record<string, unknown>> = [];
        if (message.content) parts.push({ text: message.content });
        if (parts.length === 0) parts.push({ text: " " });
        contents.push({ role: "model", parts });
        continue;
      }

      // History stores each tool as its own assistant turn. Re-group a parallel
      // Gemini model turn (and its function responses) so unsigned siblings stay
      // attached to the signed first part.
      const groupedCalls: LlmToolCall[] = [...toolCalls];
      const groupedTools: LlmMessage[] = [];
      let cursor = i + 1;
      while (cursor < messages.length) {
        const next = messages[cursor]!;
        if (next.role === "tool") {
          groupedTools.push(next);
          cursor++;
          continue;
        }
        if (
          next.role === "assistant" &&
          (next.toolCalls?.length ?? 0) > 0 &&
          !next.content &&
          groupedCalls.some((call) => Boolean(thoughtSignatureOf(call))) &&
          groupedCalls.every(isGeminiNativeToolCall) &&
          (next.toolCalls ?? []).every(
            (call) => isGeminiNativeToolCall(call) && !thoughtSignatureOf(call)
          )
        ) {
          groupedCalls.push(...(next.toolCalls ?? []));
          cursor++;
          continue;
        }
        break;
      }

      const signed = groupedCalls.some((call) => Boolean(thoughtSignatureOf(call)));
      const canEmitFunctionCalls =
        signed && groupedCalls.every((call) => isGeminiNativeToolCall(call) || Boolean(thoughtSignatureOf(call)));

      if (canEmitFunctionCalls) {
        const parts: Array<Record<string, unknown>> = [];
        if (message.content) parts.push({ text: message.content });
        for (const call of groupedCalls) {
          parts.push(geminiFunctionCallPartFromToolCall(call));
        }
        contents.push({ role: "model", parts });
        if (groupedTools.length > 0) {
          contents.push({
            role: "user",
            parts: groupedTools.map((toolMessage) => ({
              functionResponse: {
                name:
                  groupedCalls.find((call) => call.id === toolMessage.toolCallId)?.name ??
                  "tool_result",
                response: parseToolResponse(toolMessage.content),
              },
            })),
          });
        }
      } else {
        const summary = groupedCalls.map(summarizeToolCall).join("; ");
        const text = [message.content, `Called tools: ${summary}`].filter(Boolean).join("\n") || " ";
        contents.push({ role: "model", parts: [{ text }] });
        if (groupedTools.length > 0) {
          const resultText = groupedTools
            .map((toolMessage) => {
              const name =
                groupedCalls.find((call) => call.id === toolMessage.toolCallId)?.name ?? "tool";
              return `${name} result: ${toolMessage.content}`;
            })
            .join("\n");
          contents.push({ role: "user", parts: [{ text: resultText || " " }] });
        }
      }
      i = cursor - 1;
      continue;
    }
    if (message.role === "tool") {
      const parts: Array<Record<string, unknown>> = [];
      let j = i;
      while (j < messages.length && messages[j]!.role === "tool") {
        const toolMessage = messages[j]!;
        parts.push({
          functionResponse: {
            name: toolNameForResult(messages, j, toolMessage.toolCallId),
            response: parseToolResponse(toolMessage.content),
          },
        });
        j++;
      }
      contents.push({ role: "user", parts });
      i = j - 1;
    }
  }

  return { system, contents };
}

/**
 * Google Gemini REST adapter (`generateContent`).
 * Default model is chosen by runtime config (`gemini-3.1-flash-lite`).
 */
export class GeminiLlmAdapter implements LlmAdapter {
  readonly name = "gemini-llm";

  constructor(
    private readonly apiKey: string,
    private readonly adapterOptions: { thinkingLevel?: string } = {}
  ) {}

  async respond(
    messages: LlmMessage[],
    tools: LlmToolDefinition[],
    options: LlmRespondOptions
  ): Promise<LlmResponse> {
    const model = options.model;
    const url = `${GEMINI_ENDPOINT}/${encodeURIComponent(model)}:generateContent`;
    const { system, contents } = toGeminiContents(messages);
    const generationConfig: Record<string, unknown> = {
      temperature: options.temperature ?? 0.2,
      maxOutputTokens: resolveMaxOutputTokens(model, options.maxTokens),
    };
    const thinkingLevel = resolveThinkingLevel(model, this.adapterOptions.thinkingLevel);
    if (thinkingLevel) generationConfig["thinkingConfig"] = { thinkingLevel };
    const body: Record<string, unknown> = {
      contents: contents.length > 0 ? contents : [{ role: "user", parts: [{ text: " " }] }],
      generationConfig,
    };
    if (system) body["systemInstruction"] = { parts: [{ text: system }] };
    if (tools.length > 0) {
      body["tools"] = [{ functionDeclarations: toolDeclarations(tools) }];
    }

    const started = Date.now();
    const res = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body: JSON.stringify(body),
      },
      options.timeoutMs ?? 2500,
      options.signal
    );
    if (!res.ok) {
      throw new LlmHttpError(res.status, `Gemini HTTP ${res.status}: ${await readErrorSnippet(res)}`);
    }

    const json = (await res.json()) as Record<string, unknown>;
    const candidates = Array.isArray(json["candidates"]) ? (json["candidates"] as Array<Record<string, unknown>>) : [];
    const content = (candidates[0]?.["content"] ?? {}) as Record<string, unknown>;
    const parts = Array.isArray(content["parts"]) ? (content["parts"] as Array<Record<string, unknown>>) : [];
    const textParts: string[] = [];
    const toolCalls: LlmToolCall[] = [];
    for (const part of parts) {
      if (part["thought"] === true) continue;
      if (typeof part["text"] === "string" && part["text"].trim()) textParts.push(part["text"].trim());
      const call = part["functionCall"] as Record<string, unknown> | undefined;
      if (call && typeof call["name"] === "string") {
        const thoughtSignature = readThoughtSignature(part, call);
        toolCalls.push({
          id: crypto.randomUUID(),
          name: call["name"],
          arguments: normalizeToolArguments(call["args"] ?? {}),
          ...(thoughtSignature ? { thoughtSignature } : {}),
          geminiFunctionCallPart: cloneGeminiFunctionCallPart(part),
        });
      }
    }

    let text = textParts.join(" ").trim();
    if (toolCalls.length === 0 && text && tools.length > 0) {
      const extracted = extractToolCallsFromText(text, new Set(tools.map((tool) => tool.name)));
      if (extracted.toolCalls.length > 0) {
        toolCalls.push(
          ...extracted.toolCalls.map((call) => ({
            ...call,
            arguments: normalizeToolArguments(call.arguments),
          }))
        );
        text = extracted.remainingText;
      }
    }

    const usage = (json["usageMetadata"] ?? {}) as Record<string, unknown>;
    const promptText = messages.map((message) => message.content).join("\n");
    const inputTokens =
      typeof usage["promptTokenCount"] === "number" ? usage["promptTokenCount"] : approximateTokens(promptText);
    const thoughtTokens = typeof usage["thoughtsTokenCount"] === "number" ? usage["thoughtsTokenCount"] : 0;
    const outputTokens =
      typeof usage["candidatesTokenCount"] === "number"
        ? usage["candidatesTokenCount"] + thoughtTokens
        : approximateTokens(text) + thoughtTokens;

    return {
      text,
      toolCalls,
      model,
      provider: "gemini",
      fallbackUsed: false,
      usage: {
        inputTokens,
        outputTokens,
        ttftMs: Math.max(0, Date.now() - started),
      },
    };
  }
}
