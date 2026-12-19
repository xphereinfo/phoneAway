import { LlmTimeoutError } from "./workers-ai-llm.js";

/** HTTP failure from an external LLM provider. */
export class LlmHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "LlmHttpError";
    this.status = status;
  }
}

/**
 * Timeouts, 429s, 5xx, and network failures can fall back to Workers AI.
 * Caller aborts and other 4xx responses stay on the primary provider.
 */
export function isFallbackEligible(err: unknown): boolean {
  if (err instanceof LlmTimeoutError) return true;
  if (err instanceof LlmHttpError) return err.status === 429 || err.status >= 500;
  if (err instanceof Error && err.name === "AbortError") return false;
  const message = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  const lower = message.toLowerCase();
  if (lower.includes("abort")) return false;
  return (
    lower.includes("timeout") ||
    lower.includes("network") ||
    lower.includes("fetch failed") ||
    lower.includes("econn") ||
    lower.includes("enotfound") ||
    lower.includes("socket")
  );
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<Response> {
  if (signal?.aborted) {
    throw new DOMException("LLM call aborted", "AbortError");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (signal?.aborted) {
      throw new DOMException("LLM call aborted", "AbortError");
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw new LlmTimeoutError(timeoutMs);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function readErrorSnippet(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.replace(/\s+/g, " ").slice(0, 240);
  } catch {
    return "";
  }
}
