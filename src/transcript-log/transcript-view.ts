import type {
  CallRecord,
  CallTurnRecord,
  CallTurnReviewRecord,
} from "../types/domain.js";
import {
  resolveTurnReview,
  summarizeCallReview,
  type CallReviewSummary,
} from "./review-flags.js";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const NY_TIME_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "short",
});

export function formatNewYorkTime(isoString: string | null | undefined): string {
  if (!isoString) return "—";
  const ms = Date.parse(isoString);
  if (!Number.isFinite(ms)) return isoString;
  return NY_TIME_FORMATTER.format(new Date(ms));
}

export function formatDurationSeconds(durationS: number | null | undefined): string {
  if (durationS === null || durationS === undefined || !Number.isFinite(durationS)) {
    return "—";
  }
  const total = Math.max(0, Math.round(durationS));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function formatTurnOffsetMs(startedMs: number): string {
  const safe = Math.max(0, Math.round(startedMs));
  const totalSeconds = Math.floor(safe / 1000);
  const tenths = Math.floor((safe % 1000) / 100);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  const base = `${mins}:${String(secs).padStart(2, "0")}`;
  return tenths > 0 ? `${base}.${tenths}` : base;
}

export function formatLatencyMs(latencyMs: number | null | undefined): string {
  if (latencyMs === null || latencyMs === undefined || !Number.isFinite(latencyMs)) {
    return "—";
  }
  return `${Math.max(0, Math.round(latencyMs))} ms`;
}

export function formatSpeakerLabel(speaker: CallTurnRecord["speaker"]): "caller" | "assistant" {
  return speaker === "agent" ? "assistant" : "caller";
}

function renderToolCallsHtml(toolCalls: unknown[] | null): string {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return "";
  }

  const items = toolCalls
    .map((tc) => {
      if (tc && typeof tc === "object") {
        const obj = tc as Record<string, unknown>;
        const name =
          typeof obj["name"] === "string"
            ? obj["name"]
            : obj["function"] &&
                typeof obj["function"] === "object" &&
                typeof (obj["function"] as Record<string, unknown>)["name"] === "string"
              ? String((obj["function"] as Record<string, unknown>)["name"])
              : "tool_call";
        const okFlag =
          typeof obj["ok"] === "boolean" ? (obj["ok"] ? "ok" : "error") : null;
        const dataObj =
          obj["data"] && typeof obj["data"] === "object"
            ? (obj["data"] as Record<string, unknown>)
            : null;
        const dedup = dataObj?.["deduplicated"] === true ? "deduplicated" : null;
        const badges = [okFlag, dedup]
          .filter((b): b is string => Boolean(b))
          .map((b) => `<span class="tag">${escapeHtml(b)}</span>`)
          .join(" ");

        const argsValue = obj["arguments"];
        const argsJson =
          argsValue !== undefined ? JSON.stringify(argsValue) : JSON.stringify(obj);

        const resultNote =
          okFlag === "error" && dataObj && typeof dataObj["error"] === "string"
            ? `<div class="tool-err">Error: ${escapeHtml(dataObj["error"])}</div>`
            : "";

        return `<li class="tool-item">
          <div class="tool-head"><code>${escapeHtml(name)}</code> ${badges}</div>
          <pre class="tool-json">${escapeHtml(argsJson)}</pre>
          ${resultNote}
        </li>`;
      }
      return `<li class="tool-item"><pre class="tool-json">${escapeHtml(JSON.stringify(tc))}</pre></li>`;
    })
    .join("");

  return `<div class="tools-block">
    <div class="tools-title">Tool calls (${toolCalls.length})</div>
    <ul class="tools-list">${items}</ul>
  </div>`;
}

export interface TranscriptCallListRow {
  call: CallRecord;
  turnCount: number;
  summary: CallReviewSummary;
}

export function buildCallListRows(
  calls: CallRecord[],
  turnsByCallId: Record<string, CallTurnRecord[]>,
  reviewsByCallId: Record<string, CallTurnReviewRecord[]>
): TranscriptCallListRow[] {
  return calls.map((call) => {
    const turns = turnsByCallId[call.id] ?? [];
    const reviews = reviewsByCallId[call.id] ?? [];
    return {
      call,
      turnCount: turns.length,
      summary: summarizeCallReview(call, turns, reviews),
    };
  });
}

const SHARED_BASE_CSS = `
  * { box-sizing: border-box; }
  body {
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: #fff;
    color: #111;
    margin: 0;
    padding: 16px;
    line-height: 1.45;
  }
  .container { max-width: 1180px; margin: 0 auto; }
  header {
    border-bottom: 2px solid #111;
    padding-bottom: 10px;
    margin-bottom: 16px;
  }
  h1 { font-size: 20px; margin: 0 0 4px; font-weight: 700; letter-spacing: -0.01em; }
  .sub { font-size: 13px; color: #444; margin: 0; }
  a { color: #111; text-underline-offset: 2px; }
  a:hover { text-decoration-thickness: 2px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
  .muted { color: #666; }
  .badge {
    display: inline-block;
    border: 1px solid #111;
    padding: 1px 6px;
    font-size: 12px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    background: #fff;
    color: #111;
  }
  .badge-solid {
    background: #111;
    color: #fff;
  }
  .tag {
    display: inline-block;
    border: 1px solid #666;
    padding: 0 5px;
    font-size: 11px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    color: #222;
    background: #fff;
  }
  .pager {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-top: 16px;
    padding-top: 12px;
    border-top: 1px solid #ccc;
    font-size: 13px;
    flex-wrap: wrap;
  }
  .pager-links { display: flex; gap: 8px; }
  .btn, .pager-link {
    display: inline-block;
    border: 1px solid #111;
    background: #fff;
    color: #111;
    padding: 6px 12px;
    font-size: 13px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
    font-family: inherit;
  }
  .btn:hover, .pager-link:hover { background: #111; color: #fff; }
  .pager-link.disabled {
    border-color: #ccc;
    color: #888;
    pointer-events: none;
  }
`;

/**
 * Renders the paginated call list for `GET /phoneAwayTranscriptLog`.
 */
export function renderTranscriptCallListHtml(
  rows: TranscriptCallListRow[],
  pagination: { limit: number; offset: number; total: number }
): string {
  const { limit, offset, total } = pagination;
  const startNum = total === 0 ? 0 : offset + 1;
  const endNum = Math.min(total, offset + rows.length);
  const hasPrev = offset > 0;
  const prevOffset = Math.max(0, offset - limit);
  const hasNext = offset + rows.length < total;
  const nextOffset = offset + limit;

  const tableHtml =
    rows.length === 0
      ? `<p class="empty">No calls recorded yet.</p>`
      : `<table class="call-table">
          <thead>
            <tr>
              <th>Start time (ET)</th>
              <th>Duration</th>
              <th>Outcome</th>
              <th>Transfer reason</th>
              <th>Turns</th>
              <th>Acted differently</th>
              <th>Place to improve</th>
              <th>Call</th>
            </tr>
          </thead>
          <tbody>
            ${rows
              .map(({ call, turnCount, summary }) => {
                const startEt = formatNewYorkTime(call.startedAt);
                const duration = formatDurationSeconds(call.durationS);
                const outcome = call.outcome ?? "—";
                const transferReason = call.transferReason ?? "—";
                const actedSummary = summary.actedDifferentlySummary
                  ? escapeHtml(summary.actedDifferentlySummary)
                  : `<span class="muted">—</span>`;
                const improveSummary = summary.placeToImproveSummary
                  ? escapeHtml(summary.placeToImproveSummary)
                  : `<span class="muted">—</span>`;
                const detailHref = `/phoneAwayTranscriptLog/${encodeURIComponent(call.id)}`;

                return `<tr>
                  <td data-label="Start time (ET)" class="mono nowrap">${escapeHtml(startEt)}</td>
                  <td data-label="Duration" class="mono nowrap">${escapeHtml(duration)}</td>
                  <td data-label="Outcome"><span class="badge">${escapeHtml(outcome)}</span></td>
                  <td data-label="Transfer reason" class="mono">${escapeHtml(transferReason)}</td>
                  <td data-label="Turns" class="mono">${turnCount}</td>
                  <td data-label="Acted differently" class="summary-cell">${actedSummary}</td>
                  <td data-label="Place to improve" class="summary-cell">${improveSummary}</td>
                  <td data-label="Call" class="nowrap"><a class="btn" href="${detailHref}">Open</a></td>
                </tr>`;
              })
              .join("\n")}
          </tbody>
        </table>`;

  const prevLink = hasPrev
    ? `<a class="pager-link" href="/phoneAwayTranscriptLog?limit=${limit}&offset=${prevOffset}">Previous</a>`
    : `<span class="pager-link disabled">Previous</span>`;
  const nextLink = hasNext
    ? `<a class="pager-link" href="/phoneAwayTranscriptLog?limit=${limit}&offset=${nextOffset}">Next</a>`
    : `<span class="pager-link disabled">Next</span>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>phoneAwayTranscriptLog</title>
  <style>
    ${SHARED_BASE_CSS}
    .call-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    .call-table th, .call-table td {
      border-bottom: 1px solid #ddd;
      text-align: left;
      padding: 10px 8px;
      vertical-align: top;
    }
    .call-table th {
      border-bottom: 2px solid #111;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      white-space: nowrap;
    }
    .nowrap { white-space: nowrap; }
    .summary-cell { max-width: 240px; word-break: break-word; }
    .empty { border: 1px solid #ccc; padding: 16px; font-size: 14px; }
    @media (max-width: 820px) {
      body { padding: 12px; }
      .call-table thead { display: none; }
      .call-table, .call-table tbody, .call-table tr, .call-table td {
        display: block;
        width: 100%;
      }
      .call-table tr {
        border: 1px solid #111;
        margin-bottom: 12px;
        padding: 10px 12px;
      }
      .call-table td {
        border-bottom: 1px solid #eee;
        padding: 6px 0;
        display: flex;
        justify-content: space-between;
        gap: 12px;
        align-items: baseline;
      }
      .call-table td:last-child { border-bottom: none; padding-top: 10px; }
      .call-table td::before {
        content: attr(data-label);
        font-weight: 600;
        font-size: 12px;
        color: #444;
        flex-shrink: 0;
      }
      .summary-cell { max-width: none; text-align: right; }
      .nowrap { white-space: normal; text-align: right; }
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>phoneAwayTranscriptLog</h1>
      <p class="sub">Newest calls first · Times in America/New_York · Showing ${startNum}–${endNum} of ${total}</p>
    </header>
    ${tableHtml}
    <nav class="pager" aria-label="Pagination">
      <span>Showing ${startNum}–${endNum} of ${total} calls</span>
      <div class="pager-links">${prevLink}${nextLink}</div>
    </nav>
  </div>
</body>
</html>`;
}

/**
 * Renders the full transcript + per-turn review editor for `GET /phoneAwayTranscriptLog/:callId`.
 */
export function renderTranscriptCallDetailHtml(
  call: CallRecord,
  turns: CallTurnRecord[],
  reviews: CallTurnReviewRecord[]
): string {
  const reviewByTurnId = new Map<string, CallTurnReviewRecord>();
  for (const r of reviews) {
    reviewByTurnId.set(r.turnId, r);
  }

  const startEt = formatNewYorkTime(call.startedAt);
  const duration = formatDurationSeconds(call.durationS);
  const outcome = call.outcome ?? "—";
  const transferReason = call.transferReason ?? "—";
  const reviewActionUrl = `/phoneAwayTranscriptLog/${encodeURIComponent(call.id)}/review`;

  const emptyCallFlag =
    turns.length === 0 &&
    call.outcome === "transfer" &&
    call.transferReason === "llm_failure"
      ? `<p class="empty"><strong>Acted differently:</strong> Transfer (llm_failure) — no turns were recorded before the call ended.</p>`
      : `<p class="empty">No turns recorded for this call.</p>`;

  const transcriptHtml =
    turns.length === 0
      ? emptyCallFlag
      : `<table class="turn-table">
          <thead>
            <tr>
              <th>Turn</th>
              <th>Transcript</th>
              <th>Acted differently</th>
              <th>Place to improve</th>
            </tr>
          </thead>
          <tbody>
            ${turns
              .map((turn, idx) => {
                const speakerLabel = formatSpeakerLabel(turn.speaker);
                const speakerClass =
                  speakerLabel === "assistant" ? "badge badge-solid" : "badge";
                const offsetStr = formatTurnOffsetMs(turn.startedMs);
                const latencyStr = formatLatencyMs(turn.responseLatencyMs);
                const resolved = resolveTurnReview(
                  turn,
                  { call, turns, turnIndex: idx },
                  reviewByTurnId.get(turn.id)
                );
                const formId = `review-form-${idx}`;
                const toolsHtml = renderToolCallsHtml(turn.toolCalls);
                const actedTag = resolved.isEditedActedDifferently
                  ? `<span class="field-meta">Edited</span>`
                  : resolved.autoActedDifferently
                    ? `<span class="field-meta">Auto-flagged</span>`
                    : "";
                const savedStatus = resolved.updatedAt
                  ? `Saved ${formatNewYorkTime(resolved.updatedAt)}`
                  : "";

                return `<tr id="turn-${escapeHtml(turn.id)}">
                  <td data-label="Turn" class="meta-col">
                    <div class="turn-meta-line">
                      <span class="mono turn-seq">#${turn.seq}</span>
                      <span class="${speakerClass}">${speakerLabel}</span>
                    </div>
                    <div class="meta-kv mono"><span>Time</span><span>${escapeHtml(offsetStr)}</span></div>
                    <div class="meta-kv mono"><span>Latency</span><span>${escapeHtml(latencyStr)}</span></div>
                  </td>
                  <td data-label="Transcript" class="text-col">
                    <div class="turn-text">${escapeHtml(turn.textRedacted)}</div>
                    ${toolsHtml}
                  </td>
                  <td data-label="Acted differently" class="review-col">
                    <div class="field-head">
                      <label class="field-label" for="acted-${idx}">Acted differently</label>
                      ${actedTag}
                    </div>
                    <textarea
                      id="acted-${idx}"
                      name="actedDifferently"
                      form="${formId}"
                      rows="3"
                      placeholder=""
                    >${escapeHtml(resolved.actedDifferently)}</textarea>
                  </td>
                  <td data-label="Place to improve" class="review-col">
                    <div class="field-head">
                      <label class="field-label" for="improve-${idx}">Place to improve</label>
                    </div>
                    <textarea
                      id="improve-${idx}"
                      name="placeToImprove"
                      form="${formId}"
                      rows="3"
                      placeholder="What should change?"
                    >${escapeHtml(resolved.placeToImprove)}</textarea>
                    <form id="${formId}" class="review-form" method="POST" action="${reviewActionUrl}">
                      <input type="hidden" name="turnId" value="${escapeHtml(turn.id)}" />
                      <div class="save-row">
                        <button type="submit" class="btn save-btn">Save</button>
                        <span class="save-status" aria-live="polite">${escapeHtml(savedStatus)}</span>
                      </div>
                    </form>
                  </td>
                </tr>`;
              })
              .join("\n")}
          </tbody>
        </table>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>phoneAwayTranscriptLog</title>
  <style>
    ${SHARED_BASE_CSS}
    .back-link { display: inline-block; margin-bottom: 10px; font-size: 13px; font-weight: 600; }
    .call-meta {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 8px 16px;
      border: 1px solid #111;
      padding: 12px;
      margin-bottom: 16px;
      font-size: 13px;
    }
    .call-meta dt { font-size: 11px; text-transform: uppercase; letter-spacing: 0.03em; color: #555; }
    .call-meta dd { margin: 2px 0 0; font-weight: 600; word-break: break-word; }
    .turn-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    .turn-table th, .turn-table td {
      border-bottom: 1px solid #ccc;
      text-align: left;
      padding: 12px 8px;
      vertical-align: top;
    }
    .turn-table th {
      border-bottom: 2px solid #111;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .meta-col { width: 150px; }
    .turn-meta-line { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
    .turn-seq { font-weight: 700; }
    .meta-kv { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: #333; margin-top: 2px; }
    .text-col { min-width: 240px; }
    .turn-text { white-space: pre-wrap; word-break: break-word; font-size: 14px; }
    .tools-block {
      margin-top: 8px;
      border-top: 1px dashed #999;
      padding-top: 6px;
    }
    .tools-title {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: #444;
      margin-bottom: 4px;
      font-weight: 600;
    }
    .tools-list { list-style: none; margin: 0; padding: 0; }
    .tool-item {
      border: 1px solid #ccc;
      background: #fafafa;
      padding: 6px 8px;
      margin-bottom: 6px;
    }
    .tool-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 4px; font-size: 12px; }
    .tool-json {
      margin: 0;
      font-size: 11px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      white-space: pre-wrap;
      word-break: break-word;
      overflow-x: auto;
      color: #222;
    }
    .tool-err { margin-top: 4px; font-size: 12px; font-weight: 600; }
    .review-col { width: 240px; }
    .field-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; }
    .field-label { display: none; font-size: 12px; font-weight: 600; color: #333; }
    .field-meta { font-size: 11px; color: #555; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    textarea {
      width: 100%;
      font-family: inherit;
      font-size: 13px;
      padding: 6px 8px;
      border: 1px solid #888;
      background: #fff;
      color: #111;
      resize: vertical;
      min-height: 68px;
    }
    textarea:focus { outline: 2px solid #111; outline-offset: 0; border-color: #111; }
    .save-row {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 6px;
      flex-wrap: wrap;
    }
    .save-status { font-size: 11px; color: #555; }
    .empty { border: 1px solid #ccc; padding: 16px; font-size: 14px; }
    @media (max-width: 820px) {
      body { padding: 12px; }
      .turn-table thead { display: none; }
      .turn-table, .turn-table tbody, .turn-table tr, .turn-table td {
        display: block;
        width: 100%;
      }
      .turn-table tr {
        border: 1px solid #111;
        margin-bottom: 14px;
        padding: 10px 12px;
      }
      .turn-table td {
        border-bottom: none;
        padding: 6px 0;
        width: 100%;
        min-width: 0;
      }
      .meta-col {
        border-bottom: 1px solid #ddd !important;
        padding-bottom: 8px !important;
        margin-bottom: 4px;
      }
      .meta-kv { display: inline-flex; gap: 6px; margin-right: 12px; }
      .field-label { display: inline; }
      textarea { font-size: 16px; min-height: 76px; }
      .save-btn { min-height: 40px; padding: 8px 16px; }
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <a class="back-link" href="/phoneAwayTranscriptLog">&larr; All calls</a>
      <h1>phoneAwayTranscriptLog</h1>
      <p class="sub">Call detail · Times in America/New_York</p>
    </header>

    <dl class="call-meta">
      <div><dt>Start time (ET)</dt><dd class="mono">${escapeHtml(startEt)}</dd></div>
      <div><dt>Duration</dt><dd class="mono">${escapeHtml(duration)}</dd></div>
      <div><dt>Outcome</dt><dd><span class="badge">${escapeHtml(outcome)}</span></dd></div>
      <div><dt>Transfer reason</dt><dd class="mono">${escapeHtml(transferReason)}</dd></div>
      <div><dt>Turns</dt><dd class="mono">${turns.length}</dd></div>
      <div><dt>Call ID</dt><dd class="mono">${escapeHtml(call.id)}</dd></div>
      <div><dt>LLM</dt><dd class="mono">${escapeHtml(call.llmModel)}</dd></div>
    </dl>

    ${transcriptHtml}
  </div>

  <script>
    (function () {
      var forms = document.querySelectorAll("form.review-form");
      for (var i = 0; i < forms.length; i++) {
        (function (form) {
          var statusEl = form.querySelector(".save-status");
          var fields = document.querySelectorAll('[form="' + form.id + '"]');
          for (var j = 0; j < fields.length; j++) {
            fields[j].addEventListener("input", function () {
              if (statusEl) statusEl.textContent = "Unsaved changes";
            });
          }

          form.addEventListener("submit", function (event) {
            event.preventDefault();
            var data = new FormData(form);
            var payload = {
              turnId: String(data.get("turnId") || ""),
              actedDifferently: String(data.get("actedDifferently") || ""),
              placeToImprove: String(data.get("placeToImprove") || "")
            };
            if (statusEl) statusEl.textContent = "Saving...";
            fetch(form.action, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Accept": "application/json"
              },
              body: JSON.stringify(payload),
              credentials: "same-origin"
            })
              .then(function (res) {
                if (!res.ok) throw new Error("HTTP " + res.status);
                return res.json();
              })
              .then(function (body) {
                if (statusEl) {
                  var label = body && body.updatedAtDisplay ? "Saved " + body.updatedAtDisplay : "Saved";
                  statusEl.textContent = label;
                }
              })
              .catch(function () {
                if (statusEl) statusEl.textContent = "Save failed";
              });
          });
        })(forms[i]);
      }
    })();
  </script>
</body>
</html>`;
}
