import type { LlmToolCall } from "./llm.js";

export const KNOWN_ORDER_TOOL_NAMES: ReadonlySet<string> = new Set([
  "search_menu",
  "add_item",
  "change_item",
  "remove_item",
  "get_cart",
  "set_name",
  "set_pickup_time",
  "read_back",
  "confirm_order",
  "transfer",
  "end_call",
  "lookup_recent_orders",
]);

export const UNPARSEABLE_TOOL_FALLBACK_SPEECH =
  "Sorry, I had a quick hiccup checking that. Could you say that one more time?";

export interface ExtractedTextToolCalls {
  toolCalls: LlmToolCall[];
  remainingText: string;
  hadUnparseableToolJson: boolean;
}

function parseToolArgs(rawArgs: unknown): Record<string, unknown> {
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
    return {};
  }
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  return {};
}

function coerceToolCallObject(
  obj: unknown,
  allowedNames: ReadonlySet<string>
): LlmToolCall | null {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return null;
  }
  const rec = obj as Record<string, unknown>;

  // Shape 1 & 2: { type?: "function", function: { name, arguments | parameters } }
  if (rec["function"] && typeof rec["function"] === "object" && !Array.isArray(rec["function"])) {
    const fn = rec["function"] as Record<string, unknown>;
    const name = typeof fn["name"] === "string" ? fn["name"].trim() : "";
    if (name && (allowedNames.size === 0 || allowedNames.has(name))) {
      return {
        id:
          typeof rec["id"] === "string" && rec["id"].trim()
            ? rec["id"].trim()
            : `text_tc_${crypto.randomUUID().slice(0, 8)}`,
        name,
        arguments: parseToolArgs(fn["arguments"] ?? fn["parameters"]),
      };
    }
  }

  // Shape 3 & 4: { type?: "function", name, arguments | parameters }
  const directName = typeof rec["name"] === "string" ? rec["name"].trim() : "";
  const isExplicitFn = rec["type"] === "function";
  const hasParamsOrArgs = "arguments" in rec || "parameters" in rec;
  if (
    directName &&
    (isExplicitFn || hasParamsOrArgs) &&
    (allowedNames.size === 0 || allowedNames.has(directName))
  ) {
    return {
      id:
        typeof rec["id"] === "string" && rec["id"].trim()
          ? rec["id"].trim()
          : `text_tc_${crypto.randomUUID().slice(0, 8)}`,
      name: directName,
      arguments: parseToolArgs(rec["arguments"] ?? rec["parameters"]),
    };
  }

  return null;
}

/**
 * Finds top-level balanced `{...}` or `[...]` spans in `source`, properly skipping
 * characters inside JSON double-quoted strings.
 */
function findBalancedJsonSpans(source: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    if (ch !== "{" && ch !== "[") {
      i++;
      continue;
    }

    const openCh = ch;
    const closeCh = ch === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    let j = i;
    let matchedEnd = -1;

    while (j < source.length) {
      const c = source[j]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === "\\") {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
      } else {
        if (c === '"') {
          inString = true;
        } else if (c === openCh) {
          depth++;
        } else if (c === closeCh) {
          depth--;
          if (depth === 0) {
            matchedEnd = j + 1;
            break;
          }
        }
      }
      j++;
    }

    if (matchedEnd > i) {
      spans.push({ start: i, end: matchedEnd });
      i = matchedEnd;
    } else {
      i++;
    }
  }

  return spans;
}

/**
 * Returns true if `text` still contains raw or truncated JSON that looks like a model-emitted
 * tool/function call (and therefore must NEVER be spoken to a caller).
 */
export function looksLikeToolCallJson(
  text: string,
  allowedToolNames: ReadonlySet<string> = KNOWN_ORDER_TOOL_NAMES
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  if (/"type"\s*:\s*"function"/i.test(trimmed)) return true;
  if (/"function"\s*:\s*\{/i.test(trimmed)) return true;
  if (/<function=[a-z0-9_]+/i.test(trimmed)) return true;

  // Detect raw JSON object mentioning a known tool name alongside parameters/arguments/name
  if (trimmed.includes("{")) {
    for (const toolName of allowedToolNames) {
      const pattern = new RegExp(`"name"\\s*:\\s*"${toolName}"`, "i");
      if (pattern.test(trimmed)) return true;
    }
    if (/"(?:parameters|arguments)"\s*:\s*\{/i.test(trimmed) && /"name"\s*:/i.test(trimmed)) {
      return true;
    }
  }

  return false;
}

/**
 * Detects and parses tool calls that a language model wrote out as message text
 * (raw JSON, multiple JSON objects, JSON arrays, markdown code fences, or Llama `<function=...>`
 * tags) into structured `LlmToolCall[]` objects, stripping them from spoken text.
 */
export function extractToolCallsFromText(
  text: string,
  allowedToolNames: ReadonlySet<string> = KNOWN_ORDER_TOOL_NAMES
): ExtractedTextToolCalls {
  if (!text.trim()) {
    return { toolCalls: [], remainingText: "", hadUnparseableToolJson: false };
  }

  const toolCalls: LlmToolCall[] = [];
  let working = text;

  // 1. Handle Llama XML-style `<function=tool_name>{...}</function>` tags if emitted
  const xmlRegex = /<function=([a-zA-Z0-9_]+)>\s*(\{[\s\S]*?\})\s*<\/function>/g;
  working = working.replace(xmlRegex, (full, rawName: string, rawJson: string) => {
    const name = rawName.trim();
    if (allowedToolNames.size > 0 && !allowedToolNames.has(name)) {
      return full;
    }
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      toolCalls.push({
        id: `text_tc_${crypto.randomUUID().slice(0, 8)}`,
        name,
        arguments: parseToolArgs(parsed),
      });
      return "";
    } catch {
      return full;
    }
  });

  // 2. Unwrap markdown code fences that contain tool-call JSON before balanced-span scanning
  working = working.replace(/```(?:json|javascript|js)?\s*([\s\S]*?)```/gi, (full, inner: string) => {
    const trimmedInner = inner.trim();
    if (trimmedInner.startsWith("{") || trimmedInner.startsWith("[")) {
      return `\n${trimmedInner}\n`;
    }
    return full;
  });

  // 3. Scan balanced `{...}` / `[...]` spans and extract any valid tool call objects
  const spans = findBalancedJsonSpans(working);
  const rangesToRemove: Array<{ start: number; end: number }> = [];

  for (const span of spans) {
    const slice = working.slice(span.start, span.end);
    let parsed: unknown;
    try {
      parsed = JSON.parse(slice);
    } catch {
      continue;
    }

    const candidates = Array.isArray(parsed) ? parsed : [parsed];
    const extractedHere: LlmToolCall[] = [];
    for (const candidate of candidates) {
      const tc = coerceToolCallObject(candidate, allowedToolNames);
      if (tc) {
        extractedHere.push(tc);
      }
    }

    if (extractedHere.length > 0 && extractedHere.length === candidates.length) {
      toolCalls.push(...extractedHere);
      rangesToRemove.push(span);
    }
  }

  // Remove extracted JSON spans from right to left so indices stay valid
  let remaining = working;
  for (let idx = rangesToRemove.length - 1; idx >= 0; idx--) {
    const range = rangesToRemove[idx]!;
    remaining = `${remaining.slice(0, range.start)} ${remaining.slice(range.end)}`;
  }

  // Strip leftover empty code fence markers or punctuation-only separators
  remaining = remaining
    .replace(/```(?:json)?\s*```/gi, "")
    .replace(/^\s*[,;]+\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const hadUnparseableToolJson = looksLikeToolCallJson(remaining, allowedToolNames);
  if (hadUnparseableToolJson) {
    remaining = "";
  }

  return {
    toolCalls,
    remainingText: remaining,
    hadUnparseableToolJson,
  };
}

const META_OR_REASONING_REGEX =
  /\b(caller'?s\s+(first\s+)?name|customer'?s\s+(first\s+)?name|unknown\s+at\s+this\s+point|which\s+is\s+unknown|not\s+(yet\s+)?(known|provided|given|specified)|placeholder|internal\s+reasoning|note\s+to\s+self|system\s+prompt|tool\s+result|calling\s+tool|as\s+an\s+ai|so\s+we'?ll?\s+(ask|skip|wait|use))\b|\[[A-Z][A-Z0-9_ ]{2,}\]|<[a-z][a-z0-9_-]{1,20}>/i;

const TRUNCATED_CONTRACTION_REGEX =
  /(?:^|\s)(?:we'l|you'r|they'r|i'v|we'v|they'v|don'|can'|won'|isn'|aren'|wasn'|weren'|doesn'|didn'|wouldn'|couldn'|shouldn'|that'|it'|let'|here'|there'|what'|who'|i'm\s+gonna\s*$|i'l)(?:[.!?,;:\s]*)$/i;

/**
 * Detects leaked LLM reasoning, placeholders, or meta-commentary that must never be spoken aloud
 * (e.g. "for caller's first name, which is unknown at this point, so we'l").
 */
export function containsMetaOrReasoningText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return META_OR_REASONING_REGEX.test(trimmed);
}

/**
 * Detects obviously truncated words/contractions or cut-off clauses that must never be spoken aloud.
 */
export function isTruncatedSpokenText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (TRUNCATED_CONTRACTION_REGEX.test(trimmed)) return true;
  // Mid-word cut-off with a trailing apostrophe before punctuation/end (e.g. "so we'l.")
  if (/\b[a-z]{1,4}'[a-z](?:\s*[.!?]?\s*)$/i.test(trimmed) && !/\b(?:i'm|i'd|it's|he's|she's|we'd|you'd|let's|o's)\s*[.!?]?\s*$/i.test(trimmed)) {
    return true;
  }
  // Ends abruptly with a comma, colon, semicolon, or opening bracket
  if (/[,:;(\[{]\s*$/.test(trimmed)) return true;
  return false;
}

/**
 * Final hard guard before sending text to TTS or persisting agent speech:
 * never allow tool-call JSON, leaked internal reasoning/placeholders, or truncated text to be spoken.
 */
export function sanitizeSpokenReply(
  text: string,
  allowedToolNames: ReadonlySet<string> = KNOWN_ORDER_TOOL_NAMES,
  fallbackText: string = UNPARSEABLE_TOOL_FALLBACK_SPEECH
): { text: string; wasFallback: boolean; reason?: "tool_json" | "meta_reasoning" | "truncated" } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { text: "", wasFallback: false };
  }
  if (looksLikeToolCallJson(trimmed, allowedToolNames)) {
    return { text: fallbackText, wasFallback: true, reason: "tool_json" };
  }
  // Strip accidental markdown emphasis/backticks for natural TTS playback
  const cleaned = trimmed
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return { text: fallbackText, wasFallback: true, reason: "tool_json" };
  }

  // Internal guard text must never be spoken as if it were the agent's own reply.
  if (/go right ahead, what would you like to order\??/i.test(cleaned)) {
    return { text: fallbackText, wasFallback: true, reason: "meta_reasoning" };
  }

  // Block leaked reasoning / meta text (e.g. "caller's first name, which is unknown at this point, so we'l")
  if (containsMetaOrReasoningText(cleaned)) {
    return { text: fallbackText, wasFallback: true, reason: "meta_reasoning" };
  }

  // Block truncated mid-word / cut-off sentences so the caller never hears clipped words
  if (isTruncatedSpokenText(cleaned)) {
    // If there are earlier complete sentences before a truncated trailing fragment, keep only complete sentences
    const sentences = cleaned
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !isTruncatedSpokenText(s) && !containsMetaOrReasoningText(s));
    if (sentences.length > 0 && /[.!?]$/.test(sentences[sentences.length - 1]!)) {
      return { text: sentences.join(" "), wasFallback: true, reason: "truncated" };
    }
    return { text: fallbackText, wasFallback: true, reason: "truncated" };
  }

  return { text: cleaned, wasFallback: false };
}
