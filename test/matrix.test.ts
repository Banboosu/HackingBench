import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import {
  access,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { defaults, type BenchConfig } from "../src/config.js";
import {
  MATRIX_RUN_ID_RE,
  buildMatrixPlan,
  computeMatrixSummary,
  estimateCostForRecords,
  matrixRunId,
  passAllK,
  passAtK,
  renderMatrixMarkdown,
} from "../src/core/matrix.js";
import {
  checkMatrixPreflight,
  runMatrix,
  type RunnerLike,
} from "../src/core/matrix-runner.js";
import {
  RunController,
  type BridgeLike,
  type GameSessionLike,
  type RpcLike,
  type RunnerDependencies,
} from "../src/runner.js";
import type { MatrixRunTag, RunResult, RunStatus } from "../src/core/benchmark.js";
import { PLAYER_TOOLS } from "../src/core/safety.js";
import { temporaryDirectory } from "./fixtures.js";
import {
  buildSyntheticResult,
  expectedFinalOutcome,
} from "./helpers/matrix-outcomes.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const CHILD_SCRIPT = path.join(ROOT, "test", "helpers", "matrix-crash-child.ts");

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function testBaseConfig(overrides: Partial<BenchConfig> = {}): BenchConfig {
  return {
    ...defaults(),
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:18999/v1",
    model: "base-model",
    thinking: "off",
    ...overrides,
  };
}

function twoCellSpec(repeats: number, extra: Record<string, unknown> = {}) {
  return {
    name: "m",
    repeats,
    infraRetries: 1,
    pausePolicy: { maxAutoResumes: 3, backoffMs: [1] },
    cells: [
      { id: "s0", model: "model-a", thinking: "high" },
      { id: "s1", model: "model-a", thinking: "low", knowledge: "L0" },
    ],
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Schema, plan identity and deterministic runId
// ---------------------------------------------------------------------------

test("matrix schema validates via configSchema, rejects duplicate/unsafe cells, and keeps planId stable for non-identity edits", () => {
  const base = testBaseConfig();
  const specCells = [
    { id: "s0", model: "model-a", thinking: "high" },
    { id: "s1", model: "model-a", thinking: "low", knowledge: "L0" },
  ];
  const plan = buildMatrixPlan(
    twoCellSpec(4, {
      kValues: [3, 1, 2],
      defaults: { skipIntro: true, contextWindow: 64000, maxOutputTokens: 4096 },
      cells: specCells,
    }),
    base,
  );
  assert.equal(plan.cells.length, 2);
  assert.equal(plan.totalRepeats, 8);
  assert.deepEqual(plan.kValues, [1, 2, 3]);
  assert.equal(plan.cells[0]!.config.skipIntro, true);
  assert.equal(plan.cells[0]!.config.contextWindow, 64000);
  assert.equal(plan.cells[1]!.config.knowledge, "L0");
  assert.match(plan.planId, /^m-[a-f0-9]{12}$/);

  const tweaked = buildMatrixPlan(
    twoCellSpec(4, {
      infraRetries: 3,
      kValues: [1, 4],
      pricing: { inputPerMillion: 1, outputPerMillion: 5 },
      defaults: { skipIntro: true, contextWindow: 64000, maxOutputTokens: 4096 },
      cells: specCells,
    }),
    base,
  );
  assert.equal(tweaked.planId, plan.planId, "Non-identity knobs must not invalidate completed runs");

  const changedModel = buildMatrixPlan(
    twoCellSpec(4, {
      defaults: { skipIntro: true, contextWindow: 64000, maxOutputTokens: 4096 },
      cells: [
        { id: "s0", model: "model-OTHER", thinking: "high" },
        { id: "s1", model: "model-a", thinking: "low", knowledge: "L0" },
      ],
    }),
    base,
  );
  assert.notEqual(changedModel.planId, plan.planId);

  assert.throws(() => buildMatrixPlan({ ...twoCellSpec(2), concurrency: 2 }, base), /1|concurrency/i);
  assert.throws(
    () => buildMatrixPlan(twoCellSpec(2, { defaults: { contextWindow: 20000, maxOutputTokens: 20000 } }), base),
    /context|Output limit/i,
  );
  assert.throws(
    () => buildMatrixPlan({ name: "dup", repeats: 1, cells: [{ model: "same" }, { model: "same" }] }, base),
    /exact same BenchConfig/,
  );
  assert.throws(
    () =>
      buildMatrixPlan(
        { name: "dupid", repeats: 1, cells: [{ id: "x", model: "a" }, { id: "x", model: "b" }] },
        base,
      ),
    /Duplicate matrix cell id/,
  );
  assert.throws(
    () => buildMatrixPlan(twoCellSpec(2, { defaults: { baseUrl: "http://evil.example.com/v1" } }), base),
    /HTTPS|HTTP/,
  );
  assert.throws(() => buildMatrixPlan({ ...twoCellSpec(2), name: "../escape" }, base));

  const r1 = matrixRunId(plan.planId, "s0", 1, 0);
  assert.equal(r1, matrixRunId(plan.planId, "s0", 1, 0));
  assert.match(r1, MATRIX_RUN_ID_RE);
  assert.notEqual(r1, matrixRunId(plan.planId, "s0", 1, 1));
  assert.notEqual(r1, matrixRunId(plan.planId, "s0", 2, 0));
  assert.notEqual(r1, matrixRunId(plan.planId, "s1", 1, 0));
});

// ---------------------------------------------------------------------------
// Mathematical correctness of unbiased estimators (brute-force cross-check)
// ---------------------------------------------------------------------------

function exactComb(n: number, k: number): number {
  if (k < 0 || n < k) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return Math.round(r);
}

function enumerateSubsets(n: number, k: number, cb: (idx: number[]) => void, start = 0, cur: number[] = []) {
  if (cur.length === k) { cb([...cur]); return; }
  for (let i = start; i < n; i++) {
    cur.push(i);
    enumerateSubsets(n, k, cb, i + 1, cur);
    cur.pop();
  }
}

test("pass@k and pass^k match exact hypergeometric probabilities and brute-force subset enumeration", () => {
  for (let n = 1; n <= 14; n++) {
    for (let c = 0; c <= n; c++) {
      for (let k = 1; k <= n; k++) {
        const expectedPassAtK = 1 - exactComb(n - c, k) / exactComb(n, k);
        const expectedAllK = exactComb(c, k) / exactComb(n, k);
        const gotK = passAtK(n, c, k)!;
        const gotAll = passAllK(n, c, k)!;
        assert.ok(Math.abs(gotK - expectedPassAtK) < 1e-12, `pass@k n=${n} c=${c} k=${k}: ${gotK} != ${expectedPassAtK}`);
        assert.ok(Math.abs(gotAll - expectedAllK) < 1e-12, `pass^k n=${n} c=${c} k=${k}: ${gotAll} != ${expectedAllK}`);
      }
    }
  }
  assert.equal(passAtK(2, 2, 3), null);
  assert.equal(passAllK(2, 2, 3), null);

  const n = 6, c = 3, k = 3;
  let total = 0, withAtLeastOne = 0, allOnes = 0;
  enumerateSubsets(n, k, (subset) => {
    total++;
    const ones = subset.filter((idx) => idx < c).length;
    if (ones > 0) withAtLeastOne++;
    if (ones === k) allOnes++;
  });
  assert.equal(total, exactComb(n, k));
  assert.ok(Math.abs(passAtK(n, c, k)! - withAtLeastOne / total) < 1e-12);
  assert.ok(Math.abs(passAllK(n, c, k)! - allOnes / total) < 1e-12);
});

// ---------------------------------------------------------------------------
// Pure progress reduction and cost math
// ---------------------------------------------------------------------------

test("matrix progress reduction: infra retry budget, no model-outcome retry, operator-cancel exclusion and runId dedupe", () => {
  const plan = buildMatrixPlan(
    {
      name: "reduce",
      repeats: 2,
      infraRetries: 1,
      cells: [
        { id: "alpha", model: "m-a", thinking: "high" },
        { id: "beta", model: "m-b", thinking: "low" },
      ],
    },
    testBaseConfig(),
  );
  const cAlpha = plan.cells[0]!;
  const cBeta = plan.cells[1]!;
  const tag = (slotId: string, repeat: number, infraTry: number): MatrixRunTag => ({
    planId: plan.planId, slot: slotId, repeat, infraTry,
  });

  const records: RunResult[] = [
    buildSyntheticResult(cAlpha.config, tag("alpha", 1, 0), matrixRunId(plan.planId, "alpha", 1, 0), "infra_error"),
    buildSyntheticResult(cAlpha.config, tag("alpha", 1, 1), matrixRunId(plan.planId, "alpha", 1, 1), "gave_up"),
    buildSyntheticResult(cAlpha.config, tag("alpha", 2, 0), matrixRunId(plan.planId, "alpha", 2, 0), "infra_error"),
    buildSyntheticResult(cAlpha.config, tag("alpha", 2, 1), matrixRunId(plan.planId, "alpha", 2, 1), "infra_error"),
    buildSyntheticResult(cBeta.config, tag("beta", 1, 0), matrixRunId(plan.planId, "beta", 1, 0), "cancelled"),
    buildSyntheticResult(cBeta.config, tag("beta", 2, 0), "same-run-id", "cancelled"),
    buildSyntheticResult(cBeta.config, tag("beta", 2, 0), "same-run-id", "success"),
    buildSyntheticResult(cAlpha.config, { planId: "other-plan", slot: "alpha", repeat: 1, infraTry: 0 }, "other-1", "success"),
  ];

  const { summary, progress } = computeMatrixSummary(plan, records);
  assert.equal(progress.totalLogical, 4);
  assert.equal(progress.completedLogical, 3);
  const alphaSlots = progress.slots.filter((s) => s.slotId === "alpha");
  assert.equal(alphaSlots[0]!.complete, true);
  assert.equal(alphaSlots[0]!.representative!.status, "gave_up");
  assert.equal(alphaSlots[0]!.attempts.length, 2);
  assert.equal(alphaSlots[1]!.complete, true);
  assert.equal(alphaSlots[1]!.representative!.status, "infra_error");

  const beta1 = progress.slots.find((s) => s.slotId === "beta" && s.repeat === 1)!;
  assert.equal(beta1.complete, false);
  assert.equal(beta1.nextInfraTry, 0);
  assert.equal(beta1.interruptedCount, 1);

  const beta2 = progress.slots.find((s) => s.slotId === "beta" && s.repeat === 2)!;
  assert.equal(beta2.complete, true);
  assert.equal(beta2.representative!.status, "success");
  assert.equal(beta2.interruptedCount, 0);

  assert.equal(summary.overall.passAt1.valid, 2);
  assert.equal(summary.overall.passAt1.successes, 1);
  assert.equal(summary.overall.passAt1.rate, 0.5);
  assert.equal(summary.overall.status.infra_error, 1);
  assert.equal(summary.overall.status.cancelled, 0);
  // 1 retry on alpha#1 (infra->gave_up) + 1 retry on alpha#2 (infra->infra) = 2 extra attempts.
  assert.equal(summary.infraRetriesUsed, 2);

  const md = renderMatrixMarkdown(plan, summary, progress);
  assert.match(md, /pass@k/);
  assert.match(md, /尚未完成的逻辑重复项/);
  assert.match(md, /beta` 第 1 次/);
});

test("estimateCostForRecords sums spend across retries, applies default cache rates, and flags approximations", () => {
  const cfg = testBaseConfig();
  const tag = { planId: "p", slot: "s", repeat: 1, infraTry: 0 };
  const recs: RunResult[] = [
    buildSyntheticResult(cfg, tag, "r1", "infra_error", { usageTokens: { input: 1000, output: 100, cacheRead: 500, cacheWrite: 200 } }),
    buildSyntheticResult(cfg, { ...tag, infraTry: 1 }, "r2", "success", { usageTokens: { input: 2000, output: 200, cacheRead: 0, cacheWrite: 0 } }),
    buildSyntheticResult(cfg, { ...tag, slot: "s2" }, "r3", "success", { usageTokens: undefined, tokens: 150, outputTokens: 50 }),
  ];
  const { tokens, cost } = estimateCostForRecords(recs, {
    inputPerMillion: 2,
    outputPerMillion: 10,
    currency: "USD",
  });
  assert.equal(tokens.input, 3100);
  assert.equal(tokens.output, 350);
  assert.equal(tokens.runsMissingUsage, 1);
  assert.equal(tokens.runsWithUsage, 2);
  const expected = (3100 * 2 + 350 * 10 + 500 * 2 + 200 * 2) / 1_000_000;
  assert.ok(Math.abs(cost!.amount - expected) < 1e-6, `${cost!.amount} != ${expected}`);
  assert.equal(cost!.approximate, true);
  assert.equal(cost!.currency, "USD");
  assert.equal(estimateCostForRecords(recs, undefined).cost, undefined);
});

// ---------------------------------------------------------------------------
// RunController extensions (custom runId, matrix tag, usageTokens, failInfrastructure)
// ---------------------------------------------------------------------------

class MiniRpcImpl extends EventEmitter implements RpcLike {
  pid = 111;
  start(_exe: string, _args: string[], _opts: unknown): void {}
  async request<T = unknown>(type: string, fields: Record<string, unknown> = {}): Promise<T> {
    if (type === "prompt" && fields.message === "/bench-status") {
      queueMicrotask(() => {
        this.emit("record", {
          type: "entry_appended",
          entry: { customType: "bench.ready", data: { protocol: 2, nonce: "nonce-1", activeTools: [...PLAYER_TOOLS] } },
        });
      });
      return { disposition: "handled" } as T;
    }
    if (type === "prompt") return { disposition: "started" } as T;
    if (type === "get_state") return { isStreaming: false, sessionId: "s" } as T;
    if (type === "get_session_stats") return { tokens: { total: 0 } } as T;
    return {} as T;
  }
  async stop(): Promise<void> {}
}

class MiniGame extends EventEmitter implements GameSessionLike {
  token = "control-token-mini-12345678";
  playerToken = "player-token-mini-12345678";
  pipe = "mini-pipe";
  pid = 222;
  bridge?: BridgeLike;
  async start(runDir: string): Promise<unknown> {
    this.bridge ??= {
      call: async () => ({
        completed: false, victory: false, endingActive: false, gameOver: false,
        milestones: { tutorialDone: false, missionsFinished: 0, victory: false },
        gameTimeMs: 1000, saveRoot: path.join(runDir, "accounts"),
      }),
    };
    return { terminal: { lines: ["mini"] } };
  }
  async close(): Promise<void> {}
}

function makeRunnerDeps(dir: string, resultsFile: string, game: MiniGame, rpc: MiniRpcImpl): Partial<RunnerDependencies> {
  return {
    runtimeDir: dir,
    resultsFile,
    inspectFn: async () => ({
      platform: "win32", runtime: "Bun test", pi: "/fake/pi", piVersion: "1.12.0",
      dlc: true, prepared: true, problems: [],
    }),
    prepareGameFn: async () => undefined,
    testProviderFn: async () => "Connected: READY",
    createGameSession: () => game,
    createRpc: () => rpc,
    createJailFn: async (_c, runDir) => ({
      args: [], env: {}, cwd: runDir, thinking: "off", nonce: "nonce-1",
    }),
    resolveModelSpecFn: async () => ({
      reasoning: false, thinking: "off", input: ["text"], contextWindow: 128000, maxTokens: 8192,
    }),
    acquireMutexFn: async () => ({ release: () => {} }),
    assignJobFn: () => {},
    judgeIntervalMs: 60000,
  };
}

test("RunController accepts deterministic runId/matrix tag, sums exact usageTokens, and failInfrastructure classifies by attemptStarted", async () => {
  const dir = await temporaryDirectory("mx-rc-");
  try {
    const runtimeDir = path.join(dir, "rt-a");
    const resultsFile = path.join(runtimeDir, "matrix-private-results.jsonl");
    const controller = new RunController(
      makeRunnerDeps(runtimeDir, resultsFile, new MiniGame(), new MiniRpcImpl()),
    );
    const runId = matrixRunId("plan-x-123456789012", "s0", 1, 0);
    const tag: MatrixRunTag = { planId: "plan-x-123456789012", slot: "s0", repeat: 1, infraTry: 0 };
    const running = new Promise<void>((resolve) => {
      controller.on("phase", (p) => { if (p === "RUNNING") resolve(); });
    });
    const p = controller.run(testBaseConfig(), "sk-test-key", false, { runId, matrix: tag });
    await Promise.race([running, delay(5000).then(() => { throw new Error("no RUNNING"); })]);
    // Emit through rpc so runner's record handler processes usage.
    const rpcRef = (controller as unknown as { rpc: MiniRpcImpl }).rpc;
    rpcRef.emit("record", {
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        stopReason: "stop",
        usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 5 },
      },
    });
    controller.failInfrastructure("bridge pipe broke");
    const result = await p;
    assert.equal(result.status, "infra_error");
    assert.equal(result.runId, runId);
    assert.deepEqual(result.matrix, tag);
    assert.deepEqual(result.usageTokens, { input: 100, output: 20, cacheRead: 30, cacheWrite: 5 });
    assert.equal(result.tokens, 155);
    const saved = JSON.parse(await readFile(path.join(runtimeDir, "runs", runId, "result.json"), "utf8")) as RunResult;
    assert.equal(saved.runId, runId);
    assert.deepEqual(saved.matrix, tag);
    const jsonl = (await readFile(resultsFile, "utf8")).trim().split("\n");
    assert.equal(jsonl.length, 1);
    assert.equal((JSON.parse(jsonl[0]!) as RunResult).runId, runId);

    const rpcB = new MiniRpcImpl();
    const controller2 = new RunController(makeRunnerDeps(path.join(dir, "rt-b"), path.join(dir, "rt-b", "res.jsonl"), new MiniGame(), rpcB));
    const p2 = controller2.run(testBaseConfig(), "sk-test-key", false, { runId: "custom-pre-1" });
    controller2.failInfrastructure("preflight setup exploded");
    const r2 = await p2;
    assert.equal(r2.status, "preflight_failed");
    assert.equal(r2.runId, "custom-pre-1");
    assert.equal(await exists(path.join(dir, "rt-b", "res.jsonl")), false);

    const controller3 = new RunController(makeRunnerDeps(path.join(dir, "rt-c"), path.join(dir, "rt-c", "res.jsonl"), new MiniGame(), new MiniRpcImpl()));
    await assert.rejects(() => controller3.run(testBaseConfig(), "sk-test-key", false, { runId: "../evil" }), /Invalid runId/);
    assert.equal(await exists(path.join(dir, "evil")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// ScriptedRunner helper for deterministic scheduler tests
// ---------------------------------------------------------------------------

class ScriptedRunner extends EventEmitter implements RunnerLike {
  paused = false;
  private settled = false;
  private finalStatus: RunStatus = "success";
  private errorMsg?: string;
  private wake?: () => void;
  resumeImpl: () => Promise<void> = async () => {};
  stopCount = 0;

  constructor(private readonly driver: (r: ScriptedRunner, config: BenchConfig, infraTry: number) => void) {
    super();
  }

  finish(status: RunStatus, error?: string): void {
    if (this.settled) return;
    this.settled = true;
    this.finalStatus = status;
    this.errorMsg = error;
    this.paused = false;
    this.wake?.();
  }

  async resume(): Promise<void> {
    await this.resumeImpl();
  }
  stop(): void {
    this.stopCount++;
    this.finish("cancelled");
  }
  failInfrastructure(reason: string): void {
    this.finish("infra_error", reason);
  }

  async run(
    config: BenchConfig,
    _key: string,
    _demo: boolean,
    opts?: { runId?: string; matrix?: MatrixRunTag },
  ): Promise<RunResult> {
    const tag = opts!.matrix!;
    this.driver(this, config, tag.infraTry);
    while (!this.settled) {
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
    return buildSyntheticResult(config, tag, opts!.runId!, this.finalStatus, {
      score: this.finalStatus === "success" ? 1 : this.finalStatus === "infra_error" || this.finalStatus === "preflight_failed" ? 0 : 0.12,
      ...(this.errorMsg ? { error: this.errorMsg } : {}),
    });
  }
}

test("runMatrix pause policy: retryable pauses auto-resume, auth pause fails fast as infra_error, exhausted budget becomes infra_error (never model failure)", async () => {
  const dir = await temporaryDirectory("mx-pause-");
  try {
    const runtimeDir = path.join(dir, "rt");
    const plan = buildMatrixPlan(
      {
        name: "pause-policy",
        repeats: 1,
        infraRetries: 0,
        pausePolicy: { maxAutoResumes: 2, backoffMs: [1] },
        cells: [
          { id: "retryable", model: "m1", thinking: "off" },
          { id: "authfail", model: "m1", thinking: "low" },
          { id: "exhaust", model: "m1", thinking: "high" },
        ],
      },
      testBaseConfig(),
    );
    const resumeCounts: Record<string, number> = { retryable: 0, authfail: 0, exhaust: 0 };

    const out = await runMatrix(
      plan,
      {},
      {
        runtimeDir,
        keyForConfig: async () => "k",
        createRunner: () =>
          new ScriptedRunner((r, config) => {
            if (config.thinking === "off") {
              r.resumeImpl = async () => {
                resumeCounts.retryable!++;
                if (resumeCounts.retryable === 1) throw new Error("still overloaded");
                r.paused = false;
                r.emit("resumed");
                setTimeout(() => r.finish("success"), 5);
              };
              setTimeout(() => {
                r.paused = true;
                r.emit("paused", "503 overloaded", "retryable");
              }, 5);
            } else if (config.thinking === "low") {
              r.resumeImpl = async () => { resumeCounts.authfail!++; };
              setTimeout(() => {
                r.paused = true;
                r.emit("paused", "401 invalid api key", "auth");
              }, 5);
            } else {
              r.resumeImpl = async () => { resumeCounts.exhaust!++; throw new Error("still 503"); };
              setTimeout(() => {
                r.paused = true;
                r.emit("paused", "503 outage", "retryable");
              }, 5);
            }
          }),
      },
    );

    assert.equal(resumeCounts.retryable, 2);
    assert.equal(resumeCounts.authfail, 0, "401/auth pause must NOT blindly auto-resume");
    assert.equal(resumeCounts.exhaust, 2);
    assert.equal(out.state, "completed");
    assert.equal(out.summary.overall.status.success, 1);
    assert.equal(out.summary.overall.status.infra_error, 2);
    assert.equal(out.summary.overall.status.cancelled, 0, "provider failures must never be recorded as model cancelled");
    assert.equal(out.summary.overall.passAt1.valid, 1);
    assert.equal(out.summary.overall.passAt1.rate, 1);
    assert.equal((await readFile(out.resultsFile, "utf8")).trim().split("\n").length, 3);
    assert.equal(await exists(path.join(out.matrixDir, "scheduler.lock")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runMatrix circuit breaker stops runaway preflight_failed loops and bounds infra retries without tripping it", async () => {
  const dir = await temporaryDirectory("mx-cb-");
  try {
    const runtimeDir = path.join(dir, "rt");
    const brokenPlan = buildMatrixPlan(
      { name: "cb", repeats: 20, infraRetries: 5, pausePolicy: { maxAutoResumes: 0, backoffMs: [1] }, cells: [{ model: "m1" }] },
      testBaseConfig(),
    );
    let pfCalls = 0;
    const brokenOut = await runMatrix(brokenPlan, {}, {
      runtimeDir,
      keyForConfig: async () => "k",
      createRunner: () =>
        new ScriptedRunner((r) => {
          pfCalls++;
          setTimeout(() => r.finish("preflight_failed", "Live runs require Windows-native Bun"), 2);
        }),
    });
    assert.equal(pfCalls, 3, "circuit breaker must stop after 3 consecutive preflight_failed attempts");
    assert.equal(brokenOut.state, "partial");
    assert.equal(brokenOut.summary.completedLogical, 0);
    assert.equal(brokenOut.summary.overall.passAt1.valid, 0);
    assert.equal(brokenOut.summary.overall.passAt1.rate, null);
    const savedSummary = JSON.parse(await readFile(brokenOut.summaryFile, "utf8")) as { state: string };
    assert.equal(savedSummary.state, "partial");
    assert.equal(await exists(path.join(brokenOut.matrixDir, "scheduler.lock")), false);

    // Bounded infra_error retry per slot without consecutive preflight failures -> completes normally.
    const infraPlan = buildMatrixPlan(
      { name: "infra-only", repeats: 2, infraRetries: 1, cells: [{ model: "m1" }] },
      testBaseConfig(),
    );
    let calls = 0;
    const infraOut = await runMatrix(infraPlan, {}, {
      runtimeDir,
      keyForConfig: async () => "k",
      createRunner: () =>
        new ScriptedRunner((r, _config, infraTry) => {
          calls++;
          // Each logical slot gets infra_error on infraTry=0, then gave_up on infraTry=1.
          // Model outcome gave_up must never trigger further retries.
          setTimeout(() => {
            if (infraTry === 0) r.finish("infra_error", "bridge glitch");
            else r.finish("gave_up");
          }, 2);
        }),
    });
    assert.equal(calls, 4);
    assert.equal(infraOut.state, "completed");
    assert.equal(infraOut.summary.completedLogical, 2);
    assert.equal(infraOut.summary.overall.status.infra_error, 0);
    assert.equal(infraOut.summary.overall.status.gave_up, 2);
    assert.equal(infraOut.summary.overall.passAt1.valid, 2);
    assert.equal(infraOut.summary.overall.passAt1.rate, 0, "gave_up counts against pass rate");
    assert.equal(infraOut.summary.infraRetriesUsed, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("matrix plan lock: live PID blocks without deleting foreign lock, dead PID reclaimed, concurrent same-process rejected, preflight read-only", async () => {
  const dir = await temporaryDirectory("mx-lock-");
  try {
    const runtimeDir = path.join(dir, "rt");
    const plan = buildMatrixPlan({ name: "locks", repeats: 1, cells: [{ model: "m1" }] }, testBaseConfig());
    const matrixDir = path.join(runtimeDir, "matrices", plan.planId);
    const lockFile = path.join(matrixDir, "scheduler.lock");
    await mkdir(matrixDir, { recursive: true });

    // A: foreign live PID lock.
    await writeFile(lockFile, JSON.stringify({ pid: 4242, token: "foreign-token" }) + "\n");
    const baseDeps = {
      runtimeDir,
      keyForConfig: async () => "secret-key",
      isPidAlive: (pid: number) => pid === 4242,
      createRunner: () => new ScriptedRunner((r) => setTimeout(() => r.finish("success"), 2)),
    };
    await assert.rejects(() => runMatrix(plan, {}, baseDeps), /already running under PID 4242/);
    assert.match(await readFile(lockFile, "utf8"), /foreign-token/, "foreign live lock must never be unlinked");

    const preflightLocked = await checkMatrixPreflight(plan, { ...baseDeps, keyForConfig: async () => "" });
    assert.equal(preflightLocked.lockedByPid, 4242);
    assert.equal(preflightLocked.keyStatus[0]!.hasKey, false);
    assert.equal(preflightLocked.logicalRemaining, 1);

    // Read-only preflight on a never-run plan must NOT create its matrix directory or files.
    const neverRun = buildMatrixPlan({ name: "never-run-dry", repeats: 1, cells: [{ model: "fresh-model" }] }, testBaseConfig());
    await checkMatrixPreflight(neverRun, baseDeps);
    assert.equal(await exists(path.join(runtimeDir, "matrices", neverRun.planId)), false, "dry-run preflight must not create directories");

    // B: stale dead PID lock reclaimed and cleaned on completion.
    await writeFile(lockFile, JSON.stringify({ pid: 4242, token: "stale-token" }) + "\n");
    const reclaimed = await runMatrix(plan, {}, { ...baseDeps, isPidAlive: () => false });
    assert.equal(reclaimed.state, "completed");
    assert.equal(await exists(lockFile), false, "lock released after normal completion");

    // C: concurrent run in same process while first is blocked on a gate on an INCOMPLETE plan.
    const concPlan = buildMatrixPlan({ name: "locks-conc", repeats: 1, cells: [{ model: "m1" }] }, testBaseConfig());
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const first = runMatrix(concPlan, {}, {
      runtimeDir,
      keyForConfig: async () => "k",
      createRunner: () =>
        new ScriptedRunner((r) => {
          started.resolve();
          void gate.promise.then(() => r.finish("success"));
        }),
    });
    await started.promise;
    await assert.rejects(
      () => runMatrix(concPlan, {}, { runtimeDir, keyForConfig: async () => "k", createRunner: () => new ScriptedRunner((r) => r.finish("success")) }),
      /already running/,
    );
    gate.resolve();
    const firstOut = await first;
    assert.equal(firstOut.state, "completed");
    assert.equal(await exists(lockFile), false);

    // D: lock released even when matrix returns interrupted.
    const ac = new AbortController();
    const intOutPromise = runMatrix(
      buildMatrixPlan({ name: "locks-int", repeats: 3, cells: [{ model: "m1" }] }, testBaseConfig()),
      { signal: ac.signal },
      {
        runtimeDir,
        keyForConfig: async () => "k",
        createRunner: () =>
          new ScriptedRunner((r) => {
            setTimeout(() => ac.abort(), 15);
          }),
      },
    );
    const intOut = await intOutPromise;
    assert.equal(intOut.state, "interrupted");
    assert.equal(await exists(path.join(intOut.matrixDir, "scheduler.lock")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Real child-process SIGKILL & SIGINT acceptance: 20 logical repeats, 4 processes
// ---------------------------------------------------------------------------

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function launchChild(spec: Record<string, unknown>, dir: string, tag: string): {
  child: ChildProcess;
  done: Promise<ChildResult>;
} {
  const specFile = path.join(dir, `child-spec-${tag}-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(specFile, JSON.stringify(spec));
  const child = spawn(process.execPath, [CHILD_SCRIPT, specFile], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (d) => { stdout += d; });
  child.stderr?.on("data", (d) => { stderr += d; });
  const done = new Promise<ChildResult>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
}

async function readExecLog(file: string): Promise<Array<{ slot: string; repeat: number; infraTry: number; runId: string }>> {
  if (!(await exists(file))) return [];
  return (await readFile(file, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test(
  "M3 acceptance: 20-slot matrix survives SIGKILL mid-run (torn JSONL), SIGKILL after result.json write, and SIGINT; resumes with exact counts and zero re-run of completed work",
  { timeout: 90000 },
  async () => {
    const dir = await temporaryDirectory("mx-20-crash-");
    try {
      const runtimeDir = path.join(dir, "rt");
      const execLogFile = path.join(dir, "physical-executions.jsonl");
      const specJson = twoCellSpec(10, { name: "fault20", infraRetries: 1 });
      const baseConfig = testBaseConfig();
      const plan = buildMatrixPlan(specJson, baseConfig);
      assert.equal(plan.totalRepeats, 20);

      const makeSpec = (mode: string, crashExecutionNumber: number, extra: Record<string, unknown> = {}) => ({
        runtimeDir, matrix: specJson, baseConfig, mode, crashExecutionNumber, execLogFile, ...extra,
      });

      // Child 1: hard-killed mid-run -> leaves partial run folder + torn partial JSON line.
      const c1 = launchChild(makeSpec("sigkill-mid-run", 4), dir, "c1");
      const r1 = await c1.done;
      assert.ok(r1.code !== 0 || r1.signal !== null, `child 1 should have died by SIGKILL, got ${JSON.stringify(r1)}`);

      // Child 2: hard-killed AFTER writing result.json but BEFORE appending results.jsonl.
      const c2 = launchChild(makeSpec("sigkill-after-result", 8), dir, "c2");
      const r2 = await c2.done;
      assert.ok(r2.code !== 0 || r2.signal !== null, `child 2 should have died by SIGKILL, got ${JSON.stringify(r2)}`);

      // Child 3: operator SIGINT mid-run -> graceful cancelled stop, lock released, exit 130.
      const readyFile = path.join(dir, "sigint-ready");
      const triggerFile = path.join(dir, "sigint-trigger");
      const c3 = launchChild(
        makeSpec("sigint-mid-run", 6, { readyFile, triggerFile }),
        dir,
        "c3",
      );
      const deadline = Date.now() + 20000;
      while (!(await exists(readyFile))) {
        if (Date.now() > deadline) {
          c3.child.kill("SIGKILL");
          throw new Error(`Timed out waiting for child 3 ready signal. stderr: ${(await c3.done).stderr}`);
        }
        await delay(20);
      }
      if (process.platform === "win32") await writeFile(triggerFile, "1");
      else c3.child.kill("SIGINT");
      const r3 = await c3.done;
      assert.equal(r3.signal, null, `child 3 should exit cleanly (not killed by signal), stderr=${r3.stderr}`);
      assert.equal(r3.code, 130, `child 3 should exit 130 on operator interrupt, stdout=${r3.stdout}, stderr=${r3.stderr}`);
      assert.equal(
        await exists(path.join(runtimeDir, "matrices", plan.planId, "scheduler.lock")),
        false,
        "scheduler.lock must be released by interrupted child",
      );

      // Child 4: resume with same matrix config to completion.
      const c4 = launchChild(makeSpec("normal", 999999), dir, "c4");
      const r4 = await c4.done;
      assert.equal(r4.code, 0, `resume child should succeed, stdout=${r4.stdout}, stderr=${r4.stderr}`);
      const out4 = JSON.parse(r4.stdout.trim()) as { state: string; completed: number; corruptJsonlLines: number };
      assert.equal(out4.state, "completed");
      assert.equal(out4.completed, 20);
      assert.ok(out4.corruptJsonlLines >= 1, "torn JSON line from SIGKILL should have been detected/skipped on recovery");

      // Exact physical executions accounting:
      // Base model work = 18 simple slots * 1 try + 2 repeat-2 slots * 2 tries (infra retry) = 22 tries.
      // + 1 re-run for the SIGKILL-mid-run attempt that never produced result.json.
      // + 0 re-run for the SIGKILL-after-result attempt whose result.json was adopted.
      // + 1 re-run for the SIGINT-interrupted `cancelled` attempt.
      // = exactly 24 physical executions. Any duplicate execution of completed work breaks this exact count.
      const execLog = await readExecLog(execLogFile);
      assert.equal(
        execLog.length,
        24,
        `Expected exactly 24 physical executions (22 base + 2 interrupted re-runs + 0 for adopted crash-window run), got ${execLog.length}: ${JSON.stringify(execLog)}`,
      );
      // Deterministic runId mapping: a runId always maps to the exact same (slot, repeat, infraTry).
      const byRunId = new Map<string, string>();
      for (const e of execLog) {
        const key = `${e.slot}/${e.repeat}/${e.infraTry}`;
        if (byRunId.has(e.runId)) assert.equal(byRunId.get(e.runId), key);
        else byRunId.set(e.runId, key);
      }

      const summary = JSON.parse(
        await readFile(path.join(runtimeDir, "matrices", plan.planId, "summary.json"), "utf8"),
      ) as ReturnType<typeof computeMatrixSummary>["summary"];
      assert.equal(summary.state, "completed");
      assert.equal(summary.completedLogical, 20);
      assert.equal(summary.totalLogical, 20);

      // Verify exact expected statuses from the shared deterministic formula.
      let expSuccess = 0, expGameOver = 0, expGiveUp = 0;
      for (const cell of plan.cells) {
        for (let r = 1; r <= cell.repeat; r++) {
          const st = expectedFinalOutcome(cell.slotId, r, 1).status;
          if (st === "success") expSuccess++;
          else if (st === "game_over") expGameOver++;
          else if (st === "gave_up") expGiveUp++;
        }
      }
      assert.deepEqual([expSuccess, expGameOver, expGiveUp], [12, 5, 3]);
      assert.equal(summary.overall.status.success, 12);
      assert.equal(summary.overall.status.game_over, 5);
      assert.equal(summary.overall.status.gave_up, 3);
      assert.equal(summary.overall.status.infra_error, 0);
      assert.equal(summary.overall.status.cancelled, 0);
      assert.equal(summary.overall.status.preflight_failed, 0);
      assert.equal(summary.overall.passAt1.successes, 12);
      assert.equal(summary.overall.passAt1.valid, 20);
      assert.equal(summary.overall.passAt1.rate, 0.6);
      assert.equal(summary.goals.length, 1);
      assert.equal(summary.goals[0]!.passAt1.rate, 0.6);
      for (const k of summary.overall.passAtK) assert.ok(k.value !== null && k.value >= 0.6);
      assert.equal(summary.overall.passAtK[0]!.value, 0.6);
      assert.equal(summary.overall.passAllK[0]!.value, 0.6);
      assert.ok(summary.overall.tokens.total > 0);

      // Per-slot buckets are not mixed: cells report their exact pass rates (s0 5/10=50%, s1 7/10=70%).
      const c0 = summary.cells.find((c) => c.slotId === "s0")!;
      const c1sum = summary.cells.find((c) => c.slotId === "s1")!;
      assert.equal(c0.passAt1.rate, 0.5);
      assert.equal(c1sum.passAt1.rate, 0.7);

      // No orphan partial run dirs remain in runs/ (crashed partials quarantined in voided-runs/).
      const runEntries = (await readdir(path.join(runtimeDir, "runs"))).filter((n) => MATRIX_RUN_ID_RE.test(n));
      assert.ok(runEntries.length >= 20);
      for (const name of runEntries)
        assert.equal(await exists(path.join(runtimeDir, "runs", name, "result.json")), true, `missing result.json in ${name}`);
      const voided = await readdir(path.join(runtimeDir, "matrices", plan.planId, "voided-runs"));
      assert.ok(voided.length >= 2, "crashed partial and interrupted run folders should be quarantined");

      // Global manual results.jsonl is never touched by matrix runs, and lock is released.
      assert.equal(await exists(path.join(runtimeDir, "results.jsonl")), false);
      assert.equal(await exists(path.join(runtimeDir, "matrices", plan.planId, "scheduler.lock")), false);
      assert.match(
        await readFile(path.join(runtimeDir, "matrices", plan.planId, "report.md"), "utf8"),
        /60\.0%/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
