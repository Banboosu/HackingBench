import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Journal } from "../src/core/journal.js";
import { command } from "../src/core/process.js";
import { summarizeResults } from "../src/report.js";
import type { RunResult } from "../src/runner.js";
import { temporaryDirectory } from "./fixtures.js";
import { ROOT } from "../src/config.js";
import { childEnvironment } from "../src/core/safety.js";
import { PiRpc } from "../src/pi/rpc.js";

test("journal redacts before JSON escaping, keeping valid JSONL", async () => {
  const dir = await temporaryDirectory("journal-");
  try {
    const key = 'a-key-with-"quotes"-and-\\slashes';
    const journal = new Journal(dir, [key, "pipe-secret"]);
    journal.append("events.jsonl", {
      nested: { text: `API returned ${key}, pipe-secret` },
      data: "x".repeat(100001),
    });
    journal.append("events.jsonl", { second: true });
    await journal.close();
    const lines = (await readFile(path.join(dir, "events.jsonl"), "utf8"))
      .trim()
      .split("\n");
    assert.equal(lines.length, 2);
    const parsed = JSON.parse(lines[0]!);
    assert.equal(
      parsed.record.nested.text,
      "API returned [REDACTED], [REDACTED]",
    );
    assert.match(parsed.record.data, /omitted/);
    assert.equal(JSON.parse(lines[1]!).record.second, true);
    // append after close is a safe no-op
    journal.append("events.jsonl", { afterClose: true });
    await journal.close();
    assert.equal(
      (await readFile(path.join(dir, "events.jsonl"), "utf8")).trim().split("\n")
        .length,
      2,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("journal write failures never throw from append or reject close", async () => {
  const dir = await temporaryDirectory("journal-fail-");
  try {
    // Occupy events.jsonl with a directory so appendFile fails with EISDIR/EACCES.
    await mkdir(path.join(dir, "events.jsonl"));
    const errors: Error[] = [];
    const journal = new Journal(dir, [], (err) => errors.push(err));
    assert.doesNotThrow(() => {
      journal.append("events.jsonl", { text: "cannot write" });
      journal.append("events.jsonl", { text: "also cannot write" });
    });
    await journal.close();
    assert.ok(errors.length >= 1);
    journal.append("commands.jsonl", { droppedAfterFailure: true });
    await journal.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Bun config does not auto-load a project .env", async () => {
  const dir = await temporaryDirectory("bun-env-");
  try {
    await writeFile(
      path.join(dir, ".env"),
      "HACKINGBENCH_TEST_DOTENV=must-not-load\n",
    );
    const output = await command(
      process.execPath,
      [
        "--config=" + path.join(ROOT, "bunfig.toml"),
        "-e",
        'process.stdout.write(process.env.HACKINGBENCH_TEST_DOTENV ?? "absent")',
      ],
      { cwd: dir, env: childEnvironment() },
    );
    assert.equal(output, "absent");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owned child command success, failure, timeout and abort cleanup", async () => {
  assert.equal(
    await command(process.execPath, ["-e", 'process.stdout.write("OK")']),
    "OK",
  );
  await assert.rejects(
    () =>
      command(process.execPath, [
        "-e",
        'process.stderr.write("expected failure");process.exit(3)',
      ]),
    /expected failure/,
  );
  await assert.rejects(
    () =>
      command(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
        timeout: 40,
      }),
    /timed out/,
  );
  const ac = new AbortController();
  const running = command(
    process.execPath,
    ["-e", "setInterval(()=>{},1000)"],
    { signal: ac.signal },
  );
  ac.abort();
  await assert.rejects(() => running, /aborted/);
  await assert.rejects(
    () =>
      command(process.execPath, ["-e", "process.exit(0)"], {
        signal: AbortSignal.abort(),
      }),
    /aborted/,
  );
});

test("concurrent RPC stop callers await the same owned-process cleanup", async () => {
  const rpc = new PiRpc();
  rpc.start(
    process.execPath,
    ["-e", "process.stdin.resume();setInterval(()=>{},1000)"],
    { cwd: ROOT, env: childEnvironment() },
  );
  const pending = rpc.request("get_state");
  const rejected = assert.rejects(pending, /stopped/);
  const first = rpc.stop();
  const second = rpc.stop();
  assert.equal(first, second);
  await Promise.all([first, second, rejected]);
  await assert.rejects(() => rpc.request("get_state"), /not running/);
  assert.throws(
    () =>
      rpc.start(process.execPath, [], { cwd: ROOT, env: childEnvironment() }),
    /stopped/,
  );
});

test("throwing record listeners do not trigger protocol fault or kill PiRpc", async () => {
  const rpc = new PiRpc();
  let listenerErrors = 0;
  let faults = 0;
  const sawListenerError = Promise.withResolvers<void>();
  rpc.on("listener_error", () => {
    listenerErrors++;
    sawListenerError.resolve();
  });
  rpc.on("fault", () => {
    faults++;
  });
  rpc.on("record", () => {
    throw new Error("listener bug");
  });
  const script = [
    'process.stdout.write(JSON.stringify({ type: "notice", n: 1 }) + "\\n");',
    'process.stdin.on("data", (d) => {',
    "  const m = JSON.parse(d.toString());",
    '  process.stdout.write(JSON.stringify({ type: "response", id: m.id, success: true, data: { pong: true } }) + "\\n");',
    "});",
  ].join("\n");
  rpc.start(process.execPath, ["-e", script], {
    cwd: ROOT,
    env: childEnvironment(),
  });
  try {
    const res = await rpc.request<{ pong: boolean }>("ping", {}, 5000);
    assert.equal(res.pong, true);
    await sawListenerError.promise;
    assert.equal(listenerErrors, 1);
    assert.equal(faults, 0);
  } finally {
    await rpc.stop();
  }
});

test("RPC abort signal removes pending request and rejects promptly", async () => {
  const rpc = new PiRpc();
  rpc.start(
    process.execPath,
    ["-e", "process.stdin.resume();setInterval(()=>{},1000)"],
    { cwd: ROOT, env: childEnvironment() },
  );
  try {
    const ac = new AbortController();
    const p = rpc.request("get_state", {}, 30000, ac.signal);
    const check = assert.rejects(p, /aborted/);
    ac.abort();
    await check;
  } finally {
    await rpc.stop();
  }
});

const result = (
  status: RunResult["status"],
  extra: Partial<RunResult> = {},
): RunResult => ({
  runId: "fixture",
  status,
  score: status === "success" ? 1 : 0,
  milestones: { tutorialDone: false, missionsFinished: 0, victory: status === "success" },
  model: "test-model",
  api: "openai-completions",
  endpoint: "https://fake.example/v1",
  startedAt: "2026-01-01T00:00:00Z",
  wallMs: 1000,
  steps: 1,
  errors: 0,
  tokens: 25,
  llmMs: 10,
  toolMs: 10,
  knowledge: "L1",
  observation: "text",
  goal: "experimental-fixture",
  demo: false,
  thinking: "off",
  ...extra,
});

function dataRows(text: string): string[][] {
  return text
    .split("\n")
    .filter((l) => l.startsWith("| https:"))
    .map((line) =>
      line
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim()),
    );
}

test("pass rate counts game_over and cancelled in denominator and excludes infra/preflight/demo", () => {
  const text = summarizeResults([
    result("success"),
    result("game_over"),
    result("cancelled"),
    result("infra_error"),
    result("preflight_failed"),
    result("success", { demo: true }),
  ]);
  assert.match(text, /not a validated leaderboard/);
  const rows = dataRows(text);
  assert.equal(rows.length, 1);
  const cols = rows[0]!;
  assert.equal(cols[1], "3"); // Attempts excludes only infra_error among included rows
  assert.match(cols[2]!, /^33\.3% \(CI /);
  assert.equal(cols[3], "1"); // game over
  assert.equal(cols[4], "0"); // gave up
  assert.equal(cols[5], "1"); // cancelled
  assert.equal(cols[6], "1"); // infra errors

  const traceDeaths = summarizeResults([
    result("success"),
    ...Array.from({ length: 9 }, () => result("game_over")),
  ]);
  assert.equal(dataRows(traceDeaths)[0]![1], "10");
  assert.match(dataRows(traceDeaths)[0]![2]!, /^10\.0%/);

  const onlyInfra = summarizeResults([result("infra_error")]);
  const infraRow = dataRows(onlyInfra)[0]!;
  assert.equal(infraRow[1], "0");
  assert.equal(infraRow[2], "N/A");
  assert.equal(infraRow[6], "1");
  assert.match(
    summarizeResults([result("success", { demo: true })]),
    /No real runs/,
  );
});

test("legacy budget-stopped and preflight_failed records never enter leaderboard", () => {
  const legacy = {
    ...result("infra_error"),
    status: "budget_exhausted",
  } as unknown as RunResult;
  const text = summarizeResults([
    result("success"),
    legacy,
    result("preflight_failed"),
  ]);
  const rows = dataRows(text);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]![1], "1");
  assert.match(rows[0]![2]!, /^100\.0%/);
});

test("report keeps skipped-intro runs separate and treats legacy runs as full intro", () => {
  const text = summarizeResults([
    result("success"),
    result("success", { skipIntro: false }),
    result("gave_up", { skipIntro: true }),
  ]);
  assert.equal(dataRows(text).length, 2);
  const full = dataRows(text).find((r) => r[0]!.includes("full-intro"))!;
  assert.equal(full[1], "2");
  assert.match(full[2]!, /^100\.0%/);
  const skip = dataRows(text).find((r) => r[0]!.includes("skip-intro"))!;
  assert.equal(skip[1], "1");
  assert.match(skip[2]!, /^0\.0%/);
});

test("report separates thinking levels, endpoints, goals, context windows and harness hashes", () => {
  const text = summarizeResults([
    result("success"),
    result("success", { thinking: "high" }),
    result("success", { endpoint: "https://fake.example/another-path" }),
    result("success", { goal: "other" }),
    result("success", { contextWindow: 256000 }),
    result("success", { provenance: { pi: "1", runtime: "1", pathfinder: "1", adapter: "a", game: "g", harnessSpec: "h", content: "c" } }),
  ]);
  assert.equal(dataRows(text).length, 6);
});
