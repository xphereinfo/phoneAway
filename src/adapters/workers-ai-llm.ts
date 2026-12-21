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

const BOOLEAN_TOOL_ARG_KEYS = new Set([
  "use_defaults",
  "confirmed_large_qty",
  "caller_confirmed",
  "confirmed",
]);

const NUMERIC_TOOL_ARG_KEYS = new Set(["qty", "qty_to_remove"]);

function canonicalizeForDedup(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForDedup);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalizeForDedup(v);
      }
    }
    return out;
  }
  return value;
}

const PLACEHOLDER_TOOL_STRINGS = new Set(["", "null", "undefined", "none", "n/a", "na", "nil"]);
/** `first_name` keeps real names such as "Na" / "Nil"; other unused-name placeholders still strip. */
const FIRST_NAME_PLACEHOLDER_STRINGS = new Set(["", "null", "undefined", "none", "n/a"]);
/** Modifier option names may legitimately be "None"; other placeholders still strip. */
const MODIFIER_PLACEHOLDER_STRINGS = new Set(["", "null", "undefined", "n/a", "na", "nil"]);

/**
 * True when a string value is an LLM placeholder for an unused argument ("", "none", "null",
 * "undefined", "n/a", "na", "nil").
 */
export function isPlaceholderToolString(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== "string") return false;
  return PLACEHOLDER_TOOL_STRINGS.has(value.trim().toLowerCase());
}

/** True when a modifier token is an unused-argument placeholder, keeping a real "None" option. */
export function isPlaceholderModifierString(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== "string") return false;
  return MODIFIER_PLACEHOLDER_STRINGS.has(value.trim().toLowerCase());
}

function placeholderSetForKey(key: string): Set<string> {
  if (key === "first_name") return FIRST_NAME_PLACEHOLDER_STRINGS;
  if (key === "modifiers") return MODIFIER_PLACEHOLDER_STRINGS;
  return PLACEHOLDER_TOOL_STRINGS;
}

function normalizeScalarArg(key: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;

  if (typeof value === "string") {
    const trimmed = value.trim();
    const lower = trimmed.toLowerCase();
    if (key === "modifiers") {
      if (!trimmed || MODIFIER_PLACEHOLDER_STRINGS.has(lower) || lower === "none") {
        return [];
      }
      if (trimmed.startsWith("[")) {
        try {
          const arr = JSON.parse(trimmed) as unknown;
          if (Array.isArray(arr)) {
            return normalizeModifiersArg(arr);
          }
        } catch {
          // fall through to single-item list
        }
      }
      return [trimmed];
    }
    if (!trimmed || placeholderSetForKey(key).has(lower)) {
      return null;
    }
    if (BOOLEAN_TOOL_ARG_KEYS.has(key)) {
      if (lower === "true" || lower === "yes" || lower === "1") return true;
      if (lower === "false" || lower === "no" || lower === "0") return false;
      return false;
    }
    if (NUMERIC_TOOL_ARG_KEYS.has(key)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) return parsed;
    }
    if (lower === "true") return true;
    if (lower === "false") return false;
    return trimmed;
  }

  if (key === "modifiers" && Array.isArray(value)) {
    return normalizeModifiersArg(value);
  }

  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeScalarArg("", item))
      .filter((item) => item !== null && item !== undefined);
  }

  if (typeof value === "object") {
    return normalizeToolArguments(value);
  }

  return value;
}

function normalizeModifiersArg(items: unknown[]): unknown[] {
  const result: unknown[] = [];
  for (const item of items) {
    if (item === null || item === undefined) continue;
    if (typeof item === "string") {
      const trimmed = item.trim();
      const lower = trimmed.toLowerCase();
      if (!trimmed || MODIFIER_PLACEHOLDER_STRINGS.has(lower)) continue;
      result.push(trimmed);
    } else if (typeof item === "object" && !Array.isArray(item)) {
      const normalizedObj = normalizeToolArguments(item);
      if (Object.keys(normalizedObj).length > 0) {
        result.push(normalizedObj);
      }
    }
  }
  return result;
}

/**
 * Parses and normalizes tool-call arguments from LLM outputs, converting stringified
 * primitives ("null", "false", "true", "1") into real types or `null`.
 */
export function normalizeToolArguments(rawArgs: unknown): Record<string, unknown> {
  let obj: Record<string, unknown> | null = null;
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    obj = rawArgs as Record<string, unknown>;
  }

  if (!obj) return {};

  const out: Record<string, unknown> = {};
  for (const [key, rawVal] of Object.entries(obj)) {
    if (rawVal === undefined) continue;
    out[key] = normalizeScalarArg(key, rawVal);
  }
  return out;
}

function deduplicateToolCalls(calls: LlmToolCall[]): LlmToolCall[] {
  const seen = new Set<string>();
  const deduped: LlmToolCall[] = [];
  for (const tc of calls) {
    if (!tc.name) continue;
    const key = `${tc.name}:${JSON.stringify(canonicalizeForDedup(tc.arguments ?? {}))}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(tc);
  }
  return deduped;
}

function serializeMessagesForWorkersAi(messages: LlmMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 1) {
      // Some Workers AI models (e.g. Llama 3.3) reject assistant messages with >1 tool_calls
      // ("This model only supports single tool-calls at once!"). Flatten multi-tool batches
      // with their matching tool results into sequential single-tool-call pairs.
      const toolResultsById = new Map<string, LlmMessage>();
      let j = i + 1;
      while (j < messages.length && messages[j]!.role === "tool") {
        const tm = messages[j]!;
        if (tm.toolCallId) {
          toolResultsById.set(tm.toolCallId, tm);
        }
        j++;
      }

      for (let k = 0; k < m.toolCalls.length; k++) {
        const tc = m.toolCalls[k]!;
        out.push({
          role: "assistant",
          content: k === 0 ? m.content || "" : "",
          tool_calls: [
            {
              id: tc.id,
              type: "function",
              function: {
                name: tc.name,
                arguments: JSON.stringify(tc.arguments ?? {}),
              },
            },
          ],
        });
        const matchedTool = toolResultsById.get(tc.id);
        if (matchedTool) {
          out.push({
            role: "tool",
            content: matchedTool.content,
            tool_call_id: tc.id,
          });
        }
      }
      i = j - 1;
      continue;
    }

    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length === 1) {
      const tc = m.toolCalls[0]!;
      out.push({
        role: "assistant",
        content: m.content || "",
        tool_calls: [
          {
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments ?? {}),
            },
          },
        ],
      });
      continue;
    }

    if (m.role === "tool") {
      out.push({
        role: "tool",
        content: m.content,
        ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
      });
      continue;
    }

    out.push({
      role: m.role,
      content: m.content,
    });
  }

  return out;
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
      messages: serializeMessagesForWorkersAi(messages),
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

      // Handle OpenAI Chat Completions `{ choices }`, OpenAI Responses API `{ output }`,
      // and Cloudflare native `{ response, tool_calls, usage }`.
      // Read tool_calls from ONLY ONE response shape (Workers AI can populate both
      // `choices[0].message.tool_calls` AND top-level `raw.tool_calls` for the same call).
      let text = "";
      let parsedToolCalls: LlmToolCall[] = [];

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
            parsedToolCalls.push({
              id: String(tc["id"] ?? crypto.randomUUID()),
              name: String(fn["name"] ?? ""),
              arguments: normalizeToolArguments(fn["arguments"] ?? fn["parameters"]),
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
            parsedToolCalls.push({
              id: String(item["call_id"] ?? item["id"] ?? crypto.randomUUID()),
              name: String(item["name"] ?? ""),
              arguments: normalizeToolArguments(item["arguments"] ?? item["parameters"]),
            });
          }
        }
        text = textParts.join(" ").trim();
      }

      // Fallback to top-level Cloudflare native `tool_calls` ONLY when choices/output did not supply tool calls
      if (parsedToolCalls.length === 0 && Array.isArray(raw["tool_calls"])) {
        for (const tc of raw["tool_calls"] as Array<Record<string, unknown>>) {
          const fn = (
            tc["function"] && typeof tc["function"] === "object" ? tc["function"] : tc
          ) as Record<string, unknown>;
          parsedToolCalls.push({
            id: String(tc["id"] ?? crypto.randomUUID()),
            name: String(fn["name"] ?? ""),
            arguments: normalizeToolArguments(fn["arguments"] ?? fn["parameters"]),
          });
        }
      }

      // Deduplicate identical (name, arguments) tool calls keeping the first provider ID
      let toolCalls = deduplicateToolCalls(parsedToolCalls);

      // Recover tool calls written as message text JSON (e.g. Llama 3.3 emitting {"type":"function",...})
      if (toolCalls.length === 0 && text.length > 0 && tools.length > 0) {
        const allowedNames = new Set(tools.map((t) => t.name));
        const extracted = extractToolCallsFromText(text, allowedNames);
        if (extracted.toolCalls.length > 0) {
          toolCalls = deduplicateToolCalls(
            extracted.toolCalls.map((tc) => ({
              ...tc,
              arguments: normalizeToolArguments(tc.arguments),
            }))
          );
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
