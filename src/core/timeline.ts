import { redact, terminalText } from "./safety.js";

export interface TimelineRow {
  offsetMs: number;
  category: "tool" | "assistant" | "marker";
  label: string;
  detail: string;
  isError: boolean;
}

export interface RunTimelineStats {
  spanMs: number;
  toolCalls: number;
  errorToolCalls: number;
  unfinishedToolCalls: number;
  assistantMessages: number;
  assistantErrors: number;
  compactions: number;
  skippedRecords: number;
  toolCounts: Record<string, number>;
}

export interface RunTimelineReport {
  stats: RunTimelineStats;
  /** All semantic rows in chronological order (never capped; caller formats or serializes as needed). */
  allRows: TimelineRow[];
  /** Rows after head/tail capping (used for display). */
  rows: Array<TimelineRow | { omitted: true; count: number }>;
  omitted: number;
}

interface PendingTool {
  row: TimelineRow;
  argsPreview: string;
  finished: boolean;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function asStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function cleanPreview(s: string, maxChars: number, secrets: string[]): string {
  const flat = terminalText(s).replace(/\s+/g, " ").trim();
  return redact(flat, secrets).slice(0, maxChars);
}

function extractContentText(content: unknown): { text: string; thinkingChars: number } {
  if (typeof content === "string") return { text: content, thinkingChars: 0 };
  if (!Array.isArray(content)) return { text: "", thinkingChars: 0 };
  let text = "";
  let thinkingChars = 0;
  for (const block of content) {
    if (!isObj(block)) continue;
    if (block.type === "text") text += (text ? " " : "") + asStr(block.text);
    else if (block.type === "thinking") thinkingChars += asStr(block.thinking || block.text).length;
  }
  return { text, thinkingChars };
}

function extractResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (isObj(result) && Array.isArray(result.content)) {
    const parts: string[] = [];
    for (const c of result.content)
      if (isObj(c) && c.type === "text" && typeof c.text === "string") parts.push(c.text);
    if (parts.length) return parts.join(" ");
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function parseEntry(raw: unknown): { atMs: number; rec: Record<string, unknown> } | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!isObj(obj)) return null;
  const rec = isObj(obj.record) ? obj.record : obj;
  const atRaw = asStr(obj.at) || asStr(rec.at);
  const atMs = atRaw ? Date.parse(atRaw) : NaN;
  return { atMs: Number.isFinite(atMs) ? atMs : 0, rec };
}

/**
 * Build an offline post-mortem action timeline from HackingBench events.jsonl records.
 * Pairs tool_execution_start/end by toolCallId into one row per tool action, keeps model
 * error/assistant turns and compaction/lifecycle markers, skips turn/message noise, and
 * redacts secrets + strips terminal escape codes in all previews.
 */
export function buildRunTimeline(
  input: ReadonlyArray<unknown>,
  options?: { secrets?: string[]; maxRows?: number; detailChars?: number },
): RunTimelineReport {
  const secrets = options?.secrets ?? [];
  const detailChars = Math.max(40, options?.detailChars ?? 220);
  const maxRows = Math.max(10, options?.maxRows ?? 400);

  const allRows: TimelineRow[] = [];
  const pending = new Map<string, PendingTool>();
  const toolCounts: Record<string, number> = {};
  let toolCalls = 0;
  let errorToolCalls = 0;
  let unfinishedToolCalls = 0;
  let assistantMessages = 0;
  let assistantErrors = 0;
  let compactions = 0;
  let skippedRecords = 0;
  let firstAtMs: number | undefined;

  for (const raw of input) {
    if (typeof raw === "string" && raw.trim() === "") continue;
    const parsed = parseEntry(raw);
    if (!parsed || typeof parsed.rec.type !== "string") {
      skippedRecords++;
      continue;
    }
    const { atMs, rec } = parsed;
    const offset = firstAtMs === undefined ? 0 : Math.max(0, atMs - firstAtMs);
    if (firstAtMs === undefined && atMs > 0) firstAtMs = atMs;
    const off = atMs > 0 && firstAtMs !== undefined ? Math.max(0, atMs - firstAtMs) : offset;

    const type = asStr(rec.type);
    if (type === "tool_execution_start") {
      const id = asStr(rec.toolCallId);
      const name = asStr(rec.toolName) || "unknown_tool";
      toolCalls++;
      toolCounts[name] = (toolCounts[name] ?? 0) + 1;
      let argsText = "";
      try {
        argsText = JSON.stringify(rec.args ?? {});
      } catch {
        argsText = String(rec.args);
      }
      const argsPreview = cleanPreview(argsText, detailChars, secrets);
      const row: TimelineRow = {
        offsetMs: off,
        category: "tool",
        label: name,
        detail: `args=${argsPreview} -> running...`,
        isError: false,
      };
      allRows.push(row);
      if (id) pending.set(id, { row, argsPreview, finished: false });
    } else if (type === "tool_execution_end") {
      const id = asStr(rec.toolCallId);
      const name = asStr(rec.toolName);
      const isError = rec.isError === true;
      const dur = typeof rec.durationMs === "number" ? `${Math.round(rec.durationMs)}ms` : "?ms";
      const resPreview = cleanPreview(extractResultText(rec.result), detailChars, secrets);
      const matched = id ? pending.get(id) : undefined;
      if (matched && !matched.finished) {
        matched.finished = true;
        pending.delete(id);
        matched.row.detail =
          `args=${matched.argsPreview} -> ${isError ? "ERROR" : "ok"} (${dur}) ${resPreview}`;
        matched.row.isError = isError;
      } else {
        allRows.push({
          offsetMs: off,
          category: "tool",
          label: name || "tool",
          detail: `${isError ? "ERROR" : "ok"} (${dur}) ${resPreview}`,
          isError,
        });
      }
      if (isError) errorToolCalls++;
    } else if (type === "message_end") {
      const msg = isObj(rec.message) ? rec.message : undefined;
      if (!msg || msg.role !== "assistant") continue;
      assistantMessages++;
      const stop = asStr(msg.stopReason) || "unknown";
      const isErr = stop === "error" || stop === "aborted" || typeof msg.errorMessage === "string";
      if (stop === "error") assistantErrors++;
      const { text, thinkingChars } = extractContentText(msg.content);
      const errText = asStr(msg.errorMessage);
      const bits: string[] = [];
      if (thinkingChars > 0) bits.push(`thinking:${thinkingChars}ch`);
      if (text.trim()) bits.push(cleanPreview(text, detailChars, secrets));
      if (errText) bits.push(`err=${cleanPreview(errText, detailChars, secrets)}`);
      allRows.push({
        offsetMs: off,
        category: "assistant",
        label: `assistant(${stop})`,
        detail: bits.join(" ") || "(empty)",
        isError: isErr && stop !== "toolUse",
      });
    } else if (type === "compaction_start" || type === "compaction_end") {
      if (type === "compaction_start") compactions++;
      allRows.push({
        offsetMs: off,
        category: "marker",
        label: type,
        detail: cleanPreview(asStr(rec.reason) || "", 80, secrets),
        isError: false,
      });
    } else if (
      type === "agent_start" ||
      type === "agent_end" ||
      type === "agent_settled" ||
      type === "phase" ||
      type === "paused" ||
      type === "resumed"
    ) {
      let detail = "";
      if (type === "agent_settled") detail = `aborted=${rec.aborted === true}`;
      else if (type === "phase") detail = `${asStr(rec.phase)} ${asStr(rec.activity)}`.trim();
      else if (typeof rec.text === "string") detail = cleanPreview(rec.text, detailChars, secrets);
      allRows.push({
        offsetMs: off,
        category: "marker",
        label: type,
        detail,
        isError: false,
      });
    } else if (type === "log" || type === "game_log" || type === "diagnostic") {
      const txt = asStr(rec.text);
      if (txt && /error|fail|pause|resume|infra|judge/i.test(txt))
        allRows.push({
          offsetMs: off,
          category: "marker",
          label: type,
          detail: cleanPreview(txt, detailChars, secrets),
          isError: /error|fail|infra/i.test(txt),
        });
    }
  }

  for (const p of pending.values()) {
    p.row.detail = p.row.detail.replace(/ -> running\.\.\.$/, " -> unfinished (no tool_execution_end)");
    p.row.isError = true;
    unfinishedToolCalls++;
  }

  let rows: Array<TimelineRow | { omitted: true; count: number }>;
  let omitted = 0;
  if (allRows.length > maxRows) {
    const head = Math.ceil(maxRows / 2);
    const tail = Math.max(1, maxRows - head);
    omitted = allRows.length - head - tail;
    rows = [...allRows.slice(0, head), { omitted: true, count: omitted }, ...allRows.slice(allRows.length - tail)];
  } else {
    rows = [...allRows];
  }

  return {
    stats: {
      spanMs: allRows.length ? Math.max(...allRows.map((r) => r.offsetMs)) : 0,
      toolCalls,
      errorToolCalls,
      unfinishedToolCalls,
      assistantMessages,
      assistantErrors,
      compactions,
      skippedRecords,
      toolCounts,
    },
    allRows,
    rows,
    omitted,
  };
}

function fmtSec(ms: number): string {
  return (ms / 1000).toFixed(1).padStart(6, " ");
}

/** Render compact human-readable Markdown/text report. */
export function formatRunTimeline(report: RunTimelineReport, resultJson?: unknown): string {
  const s = report.stats;
  const lines: string[] = [];
  lines.push(`# Run timeline (${s.spanMs === 0 ? "0.0" : (s.spanMs / 1000).toFixed(1)}s span)`);
  if (isObj(resultJson)) {
    const status = asStr(resultJson.status);
    const score = typeof resultJson.score === "number" ? resultJson.score : undefined;
    const wallMs = typeof resultJson.wallMs === "number" ? `${(resultJson.wallMs / 1000).toFixed(1)}s` : undefined;
    const err = asStr(resultJson.error);
    lines.push(
      `Result: status=${status || "?"}${score !== undefined ? ` score=${score}` : ""}${wallMs ? ` wall=${wallMs}` : ""}${err ? ` error=${cleanPreview(err, 200, [])}` : ""}`,
    );
  }
  lines.push(
    `Tools: ${s.toolCalls} calls (${s.errorToolCalls} error, ${s.unfinishedToolCalls} unfinished) | Assistant turns: ${s.assistantMessages} (${s.assistantErrors} error) | Compactions: ${s.compactions} | Malformed lines skipped: ${s.skippedRecords}`,
  );
  lines.push(`Tool counts: ${JSON.stringify(s.toolCounts)}`);
  lines.push("");
  for (const r of report.rows) {
    if ("omitted" in r) {
      lines.push(`... [${r.count} middle timeline rows omitted; allRows contains the full sequence] ...`);
      continue;
    }
    if (r.category === "tool") {
      lines.push(`[+${fmtSec(r.offsetMs)}s] ${r.isError ? "TOOL-ERR" : "TOOL"} ${r.label}: ${r.detail}`);
    } else {
      lines.push(`[+${fmtSec(r.offsetMs)}s] ${r.label}: ${r.detail}`);
    }
  }
  return lines.join("\n");
}
