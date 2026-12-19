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

function approximateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function chatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  return `${trimmed}/chat/completions`;
}

/**
 * Flattens multi-tool assistant turns into single-tool pairs. Groq's Llama
 * endpoints reject more than one tool call on a message, and OpenAI accepts
 * the flattened form.
 */
function toOpenAiMessages(messages: LlmMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === "assistant" && message.toolCalls && message.toolCalls.length > 0) {
      const results = new Map<string, LlmMessage>();
      let j = i + 1;
      while (j < messages.length && messages[j]!.role === "tool") {
        const toolMessage = messages[j]!;
        if (toolMessage.toolCallId) results.set(toolMessage.toolCallId, toolMessage);
        j++;
      }
      message.toolCalls.forEach((call, index) => {
        out.push({
          role: "assistant",
          content: index === 0 ? message.content || "" : "",
          tool_calls: [
            {
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
            },
          ],
        });
        const result = results.get(call.id);
        if (result) {
          out.push({ role: "tool", content: result.content, tool_call_id: call.id });
        }
      });
      i = j - 1;
      continue;
    }
    if (message.role === "tool") {
      out.push({
        role: "tool",
        content: message.content,
        ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}),
      });
      continue;
    }
    out.push({ role: message.role, content: message.content });
  }
  return out;
}

/**
 * Any OpenAI-compatible `/chat/completions` endpoint (Groq, OpenAI, and others).
 */
export class OpenAiCompatLlmAdapter implements LlmAdapter {
  readonly name = "openai-compat-llm";

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string
  ) {}

  async respond(
    messages: LlmMessage[],
    tools: LlmToolDefinition[],
    options: LlmRespondOptions
  ): Promise<LlmResponse> {
    const body: Record<string, unknown> = {
      model: options.model,
      messages: toOpenAiMessages(messages),
      temperature: options.temperature ?? 0.2,
      max_tokens: options.maxTokens ?? 180,
    };
    if (tools.length > 0) {
      body["tools"] = tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }

    const started = Date.now();
    const res = await fetchWithTimeout(
      chatCompletionsUrl(this.baseUrl),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
      },
      options.timeoutMs ?? 2500,
      options.signal
    );
    if (!res.ok) {
      throw new LlmHttpError(res.status, `OpenAI-compatible HTTP ${res.status}: ${await readErrorSnippet(res)}`);
    }

    const json = (await res.json()) as Record<string, unknown>;
    const choices = Array.isArray(json["choices"]) ? (json["choices"] as Array<Record<string, unknown>>) : [];
    const message = (choices[0]?.["message"] ?? {}) as Record<string, unknown>;
    let text = typeof message["content"] === "string" ? message["content"].trim() : "";
    const toolCalls: LlmToolCall[] = [];
    if (Array.isArray(message["tool_calls"])) {
      for (const call of message["tool_calls"] as Array<Record<string, unknown>>) {
        const fn = (call["function"] ?? call) as Record<string, unknown>;
        toolCalls.push({
          id: String(call["id"] ?? crypto.randomUUID()),
          name: String(fn["name"] ?? ""),
          arguments: normalizeToolArguments(fn["arguments"]),
        });
      }
    }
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

    const usage = (json["usage"] ?? {}) as Record<string, unknown>;
    const promptText = messages.map((entry) => entry.content).join("\n");
    return {
      text,
      toolCalls,
      model: options.model,
      provider: "openai-compat",
      fallbackUsed: false,
      usage: {
        inputTokens: typeof usage["prompt_tokens"] === "number" ? usage["prompt_tokens"] : approximateTokens(promptText),
        outputTokens:
          typeof usage["completion_tokens"] === "number" ? usage["completion_tokens"] : approximateTokens(text),
        ttftMs: Math.max(0, Date.now() - started),
      },
    };
  }
}
