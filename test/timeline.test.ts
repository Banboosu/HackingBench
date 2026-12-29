import test from "node:test";
import assert from "node:assert/strict";
import { buildRunTimeline, formatRunTimeline } from "../src/core/timeline.js";

test("run timeline pairs tool calls, flags unfinished/errors, redacts secrets and strips ANSI escapes", () => {
  const secret = "sk-supersecret123456789";
  const lines: unknown[] = [
    JSON.stringify({ at: "2026-01-01T00:00:00.000Z", record: { type: "agent_start" } }),
    JSON.stringify({ at: "2026-01-01T00:00:01.000Z", record: { type: "turn_start" } }),
    JSON.stringify({
      at: "2026-01-01T00:00:02.000Z",
      record: { type: "tool_execution_start", toolCallId: "t1", toolName: "hn_cmd", args: { cmd: "curl " + secret } },
    }),
    JSON.stringify({
      at: "2026-01-01T00:00:02.400Z",
      record: {
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "hn_cmd",
        isError: false,
        durationMs: 400,
        result: { content: [{ type: "text", text: "\u001b[31mok ANSI\u001b[0m" }] },
      },
    }),
    JSON.stringify({
      at: "2026-01-01T00:00:03.000Z",
      record: { type: "tool_execution_start", toolCallId: "t2", toolName: "hn_hub", args: { action: "list" } },
    }),
    JSON.stringify({
      at: "2026-01-01T00:00:03.100Z",
      record: {
        type: "tool_execution_end",
        toolCallId: "t2",
        toolName: "hn_hub",
        isError: true,
        durationMs: 100,
        result: { content: [{ type: "text", text: "no mission hub found" }] },
      },
    }),
    JSON.stringify({
      at: "2026-01-01T00:00:04.000Z",
      record: { type: "tool_execution_start", toolCallId: "t3", toolName: "hn_wait", args: { seconds: 10 } },
    }),
    JSON.stringify({
      at: "2026-01-01T00:00:04.500Z",
      record: {
        type: "message_end",
        message: { role: "assistant", stopReason: "error", content: [], errorMessage: `provider auth failed for ${secret}` },
      },
    }),
    "{not valid json at all",
    JSON.stringify({ at: "2026-01-01T00:00:10.000Z", record: { type: "compaction_start", reason: "threshold" } }),
    JSON.stringify({ at: "2026-01-01T00:00:12.000Z", record: { type: "compaction_end", reason: "threshold" } }),
  ];

  const report = buildRunTimeline(lines, { secrets: [secret] });
  const s = report.stats;
  assert.equal(s.toolCalls, 3);
  assert.equal(s.errorToolCalls, 1);
  assert.equal(s.unfinishedToolCalls, 1);
  assert.equal(s.assistantErrors, 1);
  assert.equal(s.compactions, 1);
  assert.equal(s.skippedRecords, 1);
  assert.equal(s.toolCounts.hn_cmd, 1);
  assert.deepEqual(s.toolCounts, { hn_cmd: 1, hn_hub: 1, hn_wait: 1 });

  const text = formatRunTimeline(report, { status: "game_over", score: 0.2, wallMs: 12000 });
  assert.ok(!text.includes(secret), "Secret leaked into timeline text");
  assert.ok(text.includes("[REDACTED]"));
  assert.ok(!text.includes("\u001b["), "ANSI escape sequence leaked into timeline text");
  assert.match(text, /status=game_over score=0\.2 wall=12\.0s/);
  assert.match(text, /TOOL-ERR hn_hub/);
  assert.match(text, /unfinished \(no tool_execution_end\)/);
  assert.match(text, /\[\+\s*12\.0s\] compaction_end/);
});

test("run timeline caps display rows with explicit omitted marker while keeping full allRows", () => {
  const rows: unknown[] = [];
  for (let i = 0; i < 60; i++) {
    rows.push({ at: `2026-01-01T00:00:${String(i).padStart(2, "0")}.000Z`, record: { type: "compaction_start" } });
  }
  const report = buildRunTimeline(rows, { maxRows: 20 });
  assert.equal(report.allRows.length, 60);
  assert.equal(report.rows.length, 21);
  assert.equal(report.omitted, 40);
  assert.ok(report.rows.some((r) => "omitted" in r && r.count === 40));
  const text = formatRunTimeline(report);
  assert.match(text, /40 middle timeline rows omitted/);
});
