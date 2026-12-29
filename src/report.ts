import path from "node:path";
import { createReadStream } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { RUNTIME } from "./config.js";
import { wilson95, type RunResult } from "./core/benchmark.js";
import { exists } from "./environment.js";

const LEGACY_STATUSES: Record<string, true> = {
  timeout: true,
  budget_exhausted: true,
  stalled: true,
};

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function summarizeResults(results: RunResult[]): string {
  const groups = new Map<string, RunResult[]>();
  for (const r of results) {
    if (r.demo || r.status === "preflight_failed" || LEGACY_STATUSES[r.status])
      continue;
    const key = JSON.stringify([
      r.endpoint,
      r.api,
      r.model,
      r.thinking ?? "unknown",
      r.knowledge,
      r.observation,
      r.skipIntro ?? false,
      r.goal,
      r.provenance?.adapter,
      r.provenance?.harnessSpec,
      r.provenance?.content,
      r.contextWindow,
      r.maxOutputTokens,
    ]);
    const bucket = groups.get(key);
    if (bucket) bucket.push(r);
    else groups.set(key, [r]);
  }
  if (!groups.size)
    return "No real runs yet. Demo results are never added to the leaderboard.\n";
  const lines = [
    "# HackingBench results",
    "",
    "Early adapter results, not a validated leaderboard. Pass rate = verified campaign victories / all real started attempts excluding only `infra_error` (game_over, gave_up, and cancelled attempts all count against pass rate). `preflight_failed`, demo, and legacy budget-stopped rows are excluded. Partial `score` is milestone progress, not a completion rate. Different endpoints, thinking levels, context/output limits, goals, intro settings, and harness/content provenance are never pooled.",
    "",
    "| Endpoint / model / settings | Attempts | Pass rate (95% CI) | Game over | Gave up | Cancelled | Infra errors | Median wall (s) | Best wall (s) | Best game time (s) | Mean score |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  const countStatus = (runs: RunResult[], status: string) =>
    runs.filter((r) => r.status === status).length;
  for (const runs of groups.values()) {
    const r = runs[0]!;
    const adapterShort = r.provenance?.adapter
      ? r.provenance.adapter.slice(0, 8)
      : "unknown";
    const harnessShort = r.provenance?.harnessSpec
      ? r.provenance.harnessSpec.slice(0, 8)
      : "unknown";
    const ctx = r.contextWindow ? `ctx:${Math.round(r.contextWindow / 1000)}k` : "ctx:?";
    const name = [
      r.endpoint,
      r.api,
      r.model,
      r.thinking ?? "unknown",
      r.knowledge,
      r.observation,
      r.skipIntro ? "skip-intro" : "full-intro",
      r.goal,
      adapterShort,
      harnessShort,
      ctx,
    ]
      .join(" / ")
      .replace(/[|\r\n]/g, " ");
    const valid = runs.filter((row) => row.status !== "infra_error");
    const successes = valid.filter((row) => row.status === "success");
    let rate = "N/A";
    if (valid.length) {
      const ci = wilson95(successes.length, valid.length)!;
      rate = `${((successes.length / valid.length) * 100).toFixed(1)}% (CI ${Math.round(ci.low * 100)}–${Math.round(ci.high * 100)}%)`;
    }
    const medianWall = valid.length
      ? (median(valid.map((row) => row.wallMs)) / 1000).toFixed(1)
      : "—";
    const bestWall = successes.length
      ? (Math.min(...successes.map((row) => row.wallMs)) / 1000).toFixed(1)
      : "—";
    const gameTimes = successes
      .map((row) => row.gameTimeMs)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const bestGameTime = gameTimes.length
      ? (Math.min(...gameTimes) / 1000).toFixed(1)
      : "—";
    const meanScore = valid.length
      ? (
          valid.reduce(
            (sum, row) => sum + (typeof row.score === "number" ? row.score : 0),
            0,
          ) / valid.length
        ).toFixed(2)
      : "—";
    lines.push(
      `| ${name} | ${valid.length} | ${rate} | ${countStatus(runs, "game_over")} | ${countStatus(runs, "gave_up")} | ${countStatus(runs, "cancelled")} | ${countStatus(runs, "infra_error")} | ${medianWall} | ${bestWall} | ${bestGameTime} | ${meanScore} |`,
    );
  }
  return lines.join("\n") + "\n";
}

export async function report(
  file = path.join(RUNTIME, "results.jsonl"),
): Promise<string> {
  const results: RunResult[] = [];
  let skippedLines = 0;
  if (await exists(file)) {
    let buffer = "";
    const handleLine = (raw: string) => {
      const line = raw.replace(/\r$/, "");
      if (!line.trim()) return;
      try {
        const row: unknown = JSON.parse(line);
        if (row && typeof row === "object" && !Array.isArray(row))
          results.push(row as RunResult);
        else skippedLines++;
      } catch {
        skippedLines++;
      }
    };
    const stream = createReadStream(file, { encoding: "utf8" });
    for await (const chunk of stream) {
      buffer += String(chunk);
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        handleLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    }
    if (buffer) handleLine(buffer);
  }
  let content = summarizeResults(results);
  if (skippedLines > 0)
    content += `\n<!-- skipped ${skippedLines} corrupt lines -->\nSkipped ${skippedLines} corrupt lines\n`;
  const outDir = path.dirname(file);
  await mkdir(outDir, { recursive: true });
  const target = path.join(outDir, "leaderboard.md");
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, content, { mode: 0o600 });
  await rename(temp, target);
  return content;
}
