import type {
  CallRecord,
  CallTurnRecord,
  CallTurnReviewRecord,
} from "../types/domain.js";

export interface TurnReviewContext {
  call: CallRecord;
  turns: CallTurnRecord[];
  turnIndex: number;
}

export interface ResolvedTurnReview {
  autoActedDifferently: string;
  actedDifferently: string;
  isEditedActedDifferently: boolean;
  placeToImprove: string;
  updatedAt: string | null;
}

export interface CallReviewSummary {
  actedDifferentlySummary: string;
  actedDifferentlyCount: number;
  placeToImproveSummary: string;
  placeToImproveCount: number;
}

function isAssistantJsonText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("{")) return true;

  // Fenced JSON block (e.g. ```json { ... } ```)
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch && fenceMatch[1]) {
    const inner = fenceMatch[1].trim();
    if (inner.startsWith("{")) return true;
    if (inner.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(inner);
        return Array.isArray(parsed) || (typeof parsed === "object" && parsed !== null);
      } catch {
        return false;
      }
    }
  }

  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return Array.isArray(parsed);
    } catch {
      return false;
    }
  }

  return false;
}

function extractToolName(toolCall: unknown): string | null {
  if (!toolCall || typeof toolCall !== "object") return null;
  const obj = toolCall as Record<string, unknown>;
  if (typeof obj["name"] === "string" && obj["name"].trim()) {
    return obj["name"].trim();
  }
  const fn = obj["function"];
  if (fn && typeof fn === "object") {
    const fnName = (fn as Record<string, unknown>)["name"];
    if (typeof fnName === "string" && fnName.trim()) {
      return fnName.trim();
    }
  }
  return null;
}

function detectRepeatedToolsInTurn(toolCalls: unknown[] | null): string[] {
  if (!Array.isArray(toolCalls) || toolCalls.length < 2) return [];
  const counts = new Map<string, number>();
  for (const tc of toolCalls) {
    const name = extractToolName(tc);
    if (!name) continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const repeated: string[] = [];
  for (const [name, count] of counts.entries()) {
    if (count >= 2) {
      repeated.push(`${name} (${count}x)`);
    }
  }
  return repeated;
}

function turnHasLlmFailureTransferTool(turn: CallTurnRecord): boolean {
  if (!Array.isArray(turn.toolCalls)) return false;
  for (const tc of turn.toolCalls) {
    if (!tc || typeof tc !== "object") continue;
    const obj = tc as Record<string, unknown>;
    const name = extractToolName(obj);
    if (name !== "transfer_to_human") continue;
    const args = obj["arguments"];
    const data = obj["data"];
    const argsReason =
      args && typeof args === "object" ? (args as Record<string, unknown>)["reason"] : undefined;
    const dataReason =
      data && typeof data === "object" ? (data as Record<string, unknown>)["reason"] : undefined;
    if (argsReason === "llm_failure" || dataReason === "llm_failure") {
      return true;
    }
  }
  return false;
}

function findLlmFailureTransferTurnIndex(call: CallRecord, turns: CallTurnRecord[]): number {
  if (call.outcome !== "transfer" || call.transferReason !== "llm_failure") {
    return -1;
  }
  if (turns.length === 0) return -1;

  for (let i = turns.length - 1; i >= 0; i--) {
    if (turnHasLlmFailureTransferTool(turns[i]!)) {
      return i;
    }
  }
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]!.speaker === "agent") {
      return i;
    }
  }
  return turns.length - 1;
}

/**
 * Simple rule-based flags for the "Acted differently" column computed strictly from stored
 * `call` and `call_turn` rows. Returns "" when nothing matches.
 */
export function detectActedDifferentlyForTurn(
  turn: CallTurnRecord,
  context: TurnReviewContext
): string {
  const flags: string[] = [];

  if (turn.speaker === "agent") {
    if (isAssistantJsonText(turn.textRedacted)) {
      flags.push("Assistant spoke JSON text");
    }
    if (/\bare you still there\??/i.test(turn.textRedacted)) {
      flags.push('Said "Are you still there?"');
    }
  }

  const repeatedTools = detectRepeatedToolsInTurn(turn.toolCalls);
  if (repeatedTools.length > 0) {
    flags.push(`Repeated tool call: ${repeatedTools.join(", ")}`);
  }

  const llmFailureIdx = findLlmFailureTransferTurnIndex(context.call, context.turns);
  if (llmFailureIdx === context.turnIndex) {
    flags.push("Transfer (llm_failure)");
  }

  return flags.join("; ");
}

/**
 * Combines rule-based auto-flags with any reviewer-saved overrides/notes for a single turn.
 * - If the reviewer saved `actedDifferently` (including "" to clear a flag), the saved value wins.
 * - Otherwise, the rule-based auto-flag is shown.
 */
export function resolveTurnReview(
  turn: CallTurnRecord,
  context: TurnReviewContext,
  savedReview: CallTurnReviewRecord | undefined
): ResolvedTurnReview {
  const autoActedDifferently = detectActedDifferentlyForTurn(turn, context);
  const hasSavedActed = savedReview !== undefined && savedReview.actedDifferently !== null;
  const actedDifferently = hasSavedActed
    ? (savedReview.actedDifferently ?? "")
    : autoActedDifferently;
  const placeToImprove = savedReview?.placeToImprove ?? "";

  return {
    autoActedDifferently,
    actedDifferently,
    isEditedActedDifferently: hasSavedActed,
    placeToImprove,
    updatedAt: savedReview?.updatedAt ?? null,
  };
}

function truncateText(text: string, maxLen: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function summarizeEntries(entries: string[], unitSingular: string, unitPlural: string): string {
  if (entries.length === 0) return "";
  if (entries.length === 1) {
    return truncateText(entries[0]!, 88);
  }
  const unique = Array.from(new Set(entries.map((e) => e.replace(/\s+/g, " ").trim())));
  const prefix = `${entries.length} ${entries.length === 1 ? unitSingular : unitPlural}: `;
  return `${prefix}${truncateText(unique.join(" · "), Math.max(24, 96 - prefix.length))}`;
}

/**
 * Builds short call-list summaries for "Acted differently" and "Place to improve" across all turns
 * of a call (matching what appears on the call detail view).
 */
export function summarizeCallReview(
  call: CallRecord,
  turns: CallTurnRecord[],
  reviews: CallTurnReviewRecord[]
): CallReviewSummary {
  const reviewByTurnId = new Map<string, CallTurnReviewRecord>();
  for (const r of reviews) {
    reviewByTurnId.set(r.turnId, r);
  }

  const actedEntries: string[] = [];
  const improveEntries: string[] = [];

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    const resolved = resolveTurnReview(
      turn,
      { call, turns, turnIndex: i },
      reviewByTurnId.get(turn.id)
    );
    if (resolved.actedDifferently.trim()) {
      actedEntries.push(resolved.actedDifferently.trim());
    }
    if (resolved.placeToImprove.trim()) {
      improveEntries.push(resolved.placeToImprove.trim());
    }
  }

  // Edge case: a 0-turn call that still ended in transfer with reason llm_failure
  if (
    turns.length === 0 &&
    call.outcome === "transfer" &&
    call.transferReason === "llm_failure"
  ) {
    actedEntries.push("Transfer (llm_failure)");
  }

  return {
    actedDifferentlySummary: summarizeEntries(actedEntries, "turn", "turns"),
    actedDifferentlyCount: actedEntries.length,
    placeToImproveSummary: summarizeEntries(improveEntries, "note", "notes"),
    placeToImproveCount: improveEntries.length,
  };
}
