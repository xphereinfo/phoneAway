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

function approximateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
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

function toGeminiContents(messages: LlmMessage[]): {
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
      const parts: Array<Record<string, unknown>> = [];
      if (message.content) parts.push({ text: message.content });
      for (const call of message.toolCalls ?? []) {
        parts.push({ functionCall: { name: call.name, args: call.arguments ?? {} } });
      }
      if (parts.length === 0) parts.push({ text: " " });
      contents.push({ role: "model", parts });
      continue;
    }
    if (message.role === "tool") {
      const parts: Array<Record<string, unknown>> = [];
      let j = i;
      while (j < messages.length && messages[j]!.role === "tool") {
        const toolMessage = messages[j]!;
        const name =
          messages
            .slice(0, j)
            .reverse()
            .flatMap((prior) => prior.toolCalls ?? [])
            .find((call) => call.id === toolMessage.toolCallId)?.name ?? "tool_result";
        let response: Record<string, unknown> = { result: toolMessage.content };
        try {
          const parsed = JSON.parse(toolMessage.content) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            response = parsed as Record<string, unknown>;
          }
        } catch {
          // Keep the spoken/string result wrapped.
        }
        parts.push({ functionResponse: { name, response } });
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

  constructor(private readonly apiKey: string) {}

  async respond(
    messages: LlmMessage[],
    tools: LlmToolDefinition[],
    options: LlmRespondOptions
  ): Promise<LlmResponse> {
    const model = options.model;
    const url = `${GEMINI_ENDPOINT}/${encodeURIComponent(model)}:generateContent`;
    const { system, contents } = toGeminiContents(messages);
    const body: Record<string, unknown> = {
      contents: contents.length > 0 ? contents : [{ role: "user", parts: [{ text: " " }] }],
      generationConfig: {
        temperature: options.temperature ?? 0.2,
        maxOutputTokens: options.maxTokens ?? 180,
      },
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
      if (typeof part["text"] === "string" && part["text"].trim()) textParts.push(part["text"].trim());
      const call = part["functionCall"] as Record<string, unknown> | undefined;
      if (call && typeof call["name"] === "string") {
        toolCalls.push({
          id: crypto.randomUUID(),
          name: call["name"],
          arguments: normalizeToolArguments(call["args"] ?? {}),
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
    const outputTokens =
      typeof usage["candidatesTokenCount"] === "number"
        ? usage["candidatesTokenCount"]
        : approximateTokens(text);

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
