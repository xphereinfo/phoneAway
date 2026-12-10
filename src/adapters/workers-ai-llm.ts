import type { WorkersAiRunner } from "./flux-stt.js";
import type {
  LlmAdapter,
  LlmMessage,
  LlmRespondOptions,
  LlmResponse,
  LlmToolCall,
  LlmToolDefinition,
} from "./llm.js";
import { extractToolCallsFromText } from "./tool-call-parser.js";

export class WorkersAiQuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkersAiQuotaError";
  }
}

export class LlmTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`LLM request exceeded ${timeoutMs} ms timeout`);
    this.name = "LlmTimeoutError";
  }
}

function isQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return msg.includes("quota") || msg.includes("neuron") || msg.includes("429") || msg.includes("rate limit");
}

function approximateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Config-driven Cloudflare Workers AI LLM adapter (Section 6.1, PA-004).
 * No model is locked in here — `options.model` is supplied from runtime configuration
 * once the Week 1 benchmark selects the winning model.
 */
export class WorkersAiLlmAdapter implements LlmAdapter {
  readonly name = "workers-ai-llm";

  constructor(private readonly ai: WorkersAiRunner) {}

  async respond(
    messages: LlmMessage[],
    tools: LlmToolDefinition[],
    options: LlmRespondOptions
  ): Promise<LlmResponse> {
    if (!options.model || options.model === "benchmark-pending") {
      throw new Error(
        "LLM model is not configured yet (LLM_MODEL=benchmark-pending). Run the Week 1 model benchmark and set LLM_MODEL in config."
      );
    }

    const startedAt = Date.now();
    const timeoutMs = options.timeoutMs ?? 4000;

    const input: Record<string, unknown> = {
      messages: messages.map((m) => {
        if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
          return {
            role: "assistant",
            content: m.content || "",
            tool_calls: m.toolCalls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.arguments ?? {}),
              },
            })),
          };
        }
        if (m.role === "tool") {
          return {
            role: "tool",
            content: m.content,
            ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
          };
        }
        return {
          role: m.role,
          content: m.content,
        };
      }),
      temperature: options.temperature ?? 0.3,
      max_tokens: options.maxTokens ?? 180,
    };

    if (tools.length > 0) {
      input["tools"] = tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => reject(new LlmTimeoutError(timeoutMs)), timeoutMs);
    });

    try {
      const raw = (await Promise.race([
        this.ai.run(options.model, input),
        timeoutPromise,
      ])) as Record<string, unknown>;

      if (options.signal?.aborted) {
        throw new DOMException("LLM call aborted", "AbortError");
      }

      const ttftMs = Math.max(0, Date.now() - startedAt);

      // Handle Cloudflare native `{ response, tool_calls, usage }`,
      // OpenAI Chat Completions `{ choices }`, and OpenAI Responses API `{ output }`.
      let text = "";
      const toolCalls: LlmToolCall[] = [];

      const parseArgs = (rawArgs: unknown): Record<string, unknown> => {
        if (typeof rawArgs === "string") {
          try {
            const parsed = JSON.parse(rawArgs) as unknown;
            return parsed && typeof parsed === "object" && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : {};
          } catch {
            return {};
          }
        }
        if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
          return rawArgs as Record<string, unknown>;
        }
        return {};
      };

      if (typeof raw["response"] === "string") {
        text = raw["response"].trim();
      } else if (Array.isArray(raw["choices"]) && raw["choices"].length > 0) {
        const firstChoice = raw["choices"][0] as Record<string, unknown>;
        const msgObj = (firstChoice["message"] ?? {}) as Record<string, unknown>;
        if (typeof msgObj["content"] === "string") {
          text = msgObj["content"].trim();
        }
        if (Array.isArray(msgObj["tool_calls"])) {
          for (const tc of msgObj["tool_calls"] as Array<Record<string, unknown>>) {
            const fn = (tc["function"] ?? tc) as Record<string, unknown>;
            toolCalls.push({
              id: String(tc["id"] ?? crypto.randomUUID()),
              name: String(fn["name"] ?? ""),
              arguments: parseArgs(fn["arguments"] ?? fn["parameters"]),
            });
          }
        }
      } else if (Array.isArray(raw["output"])) {
        const textParts: string[] = [];
        for (const item of raw["output"] as Array<Record<string, unknown>>) {
          if (item["type"] === "message" && Array.isArray(item["content"])) {
            for (const part of item["content"] as Array<Record<string, unknown>>) {
              if (typeof part["text"] === "string") {
                textParts.push(part["text"]);
              }
            }
          } else if (item["type"] === "function_call") {
            toolCalls.push({
              id: String(item["call_id"] ?? item["id"] ?? crypto.randomUUID()),
              name: String(item["name"] ?? ""),
              arguments: parseArgs(item["arguments"] ?? item["parameters"]),
            });
          }
        }
        text = textParts.join(" ").trim();
      }

      if (Array.isArray(raw["tool_calls"])) {
        for (const tc of raw["tool_calls"] as Array<Record<string, unknown>>) {
          const fn = (
            tc["function"] && typeof tc["function"] === "object" ? tc["function"] : tc
          ) as Record<string, unknown>;
          toolCalls.push({
            id: String(tc["id"] ?? crypto.randomUUID()),
            name: String(fn["name"] ?? ""),
            arguments: parseArgs(fn["arguments"] ?? fn["parameters"]),
          });
        }
      }

      // Recover tool calls written as message text JSON (e.g. Llama 3.3 emitting {"type":"function",...})
      if (toolCalls.length === 0 && text.length > 0 && tools.length > 0) {
        const allowedNames = new Set(tools.map((t) => t.name));
        const extracted = extractToolCallsFromText(text, allowedNames);
        if (extracted.toolCalls.length > 0) {
          toolCalls.push(...extracted.toolCalls);
          text = extracted.remainingText;
        }
      }

      const usageRaw = (raw["usage"] ?? {}) as Record<string, unknown>;
      const promptText = messages.map((m) => m.content).join("\n");
      const rawIn = usageRaw["prompt_tokens"] ?? usageRaw["input_tokens"];
      const rawOut = usageRaw["completion_tokens"] ?? usageRaw["output_tokens"];
      const inputTokens = typeof rawIn === "number" ? rawIn : approximateTokens(promptText);
      const outputTokens = typeof rawOut === "number" ? rawOut : approximateTokens(text);

      return {
        text,
        toolCalls,
        model: options.model,
        usage: {
          inputTokens,
          outputTokens,
          ttftMs,
        },
      };
    } catch (err) {
      if (isQuotaError(err)) {
        throw new WorkersAiQuotaError(err instanceof Error ? err.message : String(err));
      }
      throw err;
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
    }
  }
}
