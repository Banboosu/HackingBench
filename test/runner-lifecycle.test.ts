import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { defaults } from "../src/config.js";
import {
  RunController,
  type BridgeLike,
  type GameSessionLike,
  type RunResult,
  type RunnerDependencies,
  type RpcLike,
} from "../src/runner.js";
import { BENCHMARK_GOAL } from "../src/core/benchmark.js";
import type { JudgeResult } from "../src/game/protocol.js";
import { PLAYER_TOOLS } from "../src/core/safety.js";
import { summarizeResults, report } from "../src/report.js";
import { temporaryDirectory } from "./fixtures.js";

class FakeRpc extends EventEmitter implements RpcLike {
  pid = 43210;
  started = false;
  stopped = false;
  stopError?: Error;
  requests: Array<{ type: string; fields: Record<string, unknown> }> = [];
  onRequest?: (
    type: string,
    fields: Record<string, unknown>,
  ) => unknown | Promise<unknown>;

  start(): void {
    this.started = true;
  }
  async request<T = unknown>(
    type: string,
    fields: Record<string, unknown> = {},
  ): Promise<T> {
    this.requests.push({ type, fields });
    if (type === "prompt" && fields.message === "/bench-status") {
      this.emit("record", {
        type: "entry_appended",
        entry: {
          customType: "bench.ready",
          data: {
            protocol: 2,
            nonce: "nonce-1",
            activeTools: [...PLAYER_TOOLS],
          },
        },
      });
      return { disposition: "handled" } as T;
    }
    if (this.onRequest) return (await this.onRequest(type, fields)) as T;
    if (type === "prompt") return { disposition: "started" } as T;
    if (type === "get_state")
      return { isStreaming: false, sessionId: "fake-session" } as T;
    if (type === "get_session_stats") return { tokens: { total: 120 } } as T;
    return {} as T;
  }
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.stopError) throw this.stopError;
  }
  emitRecord(e: Record<string, unknown>): void {
    this.emit("record", e);
  }
}

class FakeGame extends EventEmitter implements GameSessionLike {
  token = "control-token-secret-123456";
  playerToken = "player-token-secret-654321";
  pipe = "fake-pipe";
  pid = 12345;
  bridge?: BridgeLike;
  closed = false;
  runDir?: string;
  beforeReturn?: (folder: string) => Promise<void>;
  startDelayMs = 0;

  async start(runDir: string): Promise<unknown> {
    this.runDir = runDir;
    if (this.startDelayMs > 0) await delay(this.startDelayMs);
    await this.beforeReturn?.(runDir);
    this.bridge ??= {
      call: async () => judgeValue(runDir),
    };
    return { terminal: { lines: ["FAKE TERMINAL"] }, network: [] };
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

function judgeValue(
  runDir: string,
  extra: Partial<JudgeResult> = {},
): JudgeResult {
  return {
    completed: false,
    victory: false,
    endingActive: false,
    gameOver: false,
    milestones: { tutorialDone: false, missionsFinished: 0, victory: false },
    gameTimeMs: 10000,
    saveRoot: path.join(runDir, "accounts"),
    ...extra,
  };
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function readJsonl(file: string): Promise<Record<string, unknown>[]> {
  if (!(await exists(file))) return [];
  return (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function phaseGate(controller: RunController, target: string) {
  const gate = Promise.withResolvers<void>();
  const onPhase = (p: string) => {
    if (p === target) {
      controller.off("phase", onPhase);
      gate.resolve();
    }
  };
  controller.on("phase", onPhase);
  return gate;
}

function withTimeout<T>(
  p: Promise<T>,
  ms = 4000,
  label = "test step",
): Promise<T> {
  // Watchdog guard only — deterministic tests resolve via events before this fires.
  return Promise.race([
    p,
    delay(ms, undefined, { ref: false }).then(() => {
      throw new Error(`Timed out waiting for ${label}`);
    }),
  ]);
}

interface Harness {
  runtimeDir: string;
  resultsFile: string;
  controller: RunController;
  game: FakeGame;
  rpc: FakeRpc;
  order: string[];
  jailTokens: string[];
  mutexReleased: () => boolean;
  run: (key?: string) => Promise<RunResult>;
}

function makeHarness(
  dir: string,
  overrides: Partial<RunnerDependencies> = {},
  configure?: (game: FakeGame, rpc: FakeRpc) => void,
): Harness {
  const runtimeDir = path.join(dir, "runtime");
  const resultsFile = path.join(runtimeDir, "results.jsonl");
  const game = new FakeGame();
  const rpc = new FakeRpc();
  configure?.(game, rpc);
  const order: string[] = [];
  const jailTokens: string[] = [];
  let released = false;

  const deps: Partial<RunnerDependencies> = {
    runtimeDir,
    inspectFn: async () => {
      order.push("inspect");
      return {
        platform: "win32",
        runtime: "Bun 1.4.5 (test)",
        pi: "/fake/pi",
        piVersion: "1.12.0",
        dlc: true,
        prepared: true,
        problems: [],
      };
    },
    prepareGameFn: async (_config, _log, options) => {
      order.push(`prepare:${options?.externalGameLock === true}`);
    },
    testProviderFn: async () => {
      order.push("testProvider");
      return "Connected: READY";
    },
    createGameSession: () => game,
    createRpc: () => rpc,
    createJailFn: async (_config, runDir, _key, _pipe, token) => {
      order.push("jail");
      jailTokens.push(token);
      return {
        args: [],
        env: {},
        cwd: runDir,
        thinking: "off",
        nonce: "nonce-1",
      };
    },
    resolveModelSpecFn: async () => ({
      reasoning: false,
      thinking: "off",
      input: ["text"],
      contextWindow: 128000,
      maxTokens: 8192,
    }),
    acquireMutexFn: async () => {
      order.push("mutex");
      return {
        release: () => {
          order.push("release-mutex");
          released = true;
        },
      };
    },
    assignJobFn: () => {},
    judgeIntervalMs: 30,
    metricsIntervalMs: 50,
    statsIntervalMs: 5000,
    ...overrides,
  };
  const controller = new RunController(deps);
  return {
    runtimeDir,
    resultsFile,
    controller,
    game,
    rpc,
    order,
    jailTokens,
    mutexReleased: () => released,
    run: (key = "sk-test-secret-key-12345") =>
      controller.run(defaults(), key, false),
  };
}

test("game exit with valid game-over.json marker yields game_over, milestone score, and report counts trace deaths against pass rate", async () => {
  const dir = await temporaryDirectory("runner-go-");
  try {
    const h = makeHarness(dir, { judgeIntervalMs: 60000 }, (game) => {
      game.bridge = {
        call: async () =>
          judgeValue(game.runDir!, {
            milestones: { tutorialDone: true, missionsFinished: 5, victory: false },
            gameTimeMs: 12000,
          }),
      };
    });
    const running = phaseGate(h.controller, "RUNNING");
    const runPromise = h.run();
    await withTimeout(running.promise, 4000, "RUNNING phase");
    await writeFile(
      path.join(h.game.runDir!, "game-over.json"),
      JSON.stringify({
        version: 1,
        reason: "traced",
        at: new Date().toISOString(),
        gameTimeMs: 15000,
      }),
    );
    h.game.emit("fault", new Error("Hacknet exited (code=0)."));
    const result = await withTimeout(runPromise, 4000, "game_over result");

    assert.equal(result.status, "game_over");
    assert.equal(result.score, 0.2);
    assert.deepEqual(result.milestones, {
      tutorialDone: true,
      missionsFinished: 5,
      victory: false,
    });
    assert.equal(result.gameOverReason, "traced");
    assert.equal(result.error, undefined);
    assert.ok(result.evidence, "records last judge evidence");
    assert.equal(h.game.closed, true);
    assert.equal(h.rpc.stopped, true);
    assert.equal(h.mutexReleased(), true);
    assert.equal(h.order.at(-1), "release-mutex");
    assert.equal(h.jailTokens[0], h.game.playerToken);
    assert.equal(h.order[0], "mutex");
    assert.ok(h.order.includes("prepare:true"));
    assert.ok(h.order.indexOf("mutex") < h.order.indexOf("inspect"));

    const persisted = await readJsonl(h.resultsFile);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0]!.status, "game_over");
    assert.equal(await exists(path.join(h.runtimeDir, "active-run.lock")), false);

    const summary = summarizeResults([
      {
        ...result,
        status: "success",
        score: 1,
        milestones: { tutorialDone: true, missionsFinished: 30, victory: true },
      },
      ...Array.from({ length: 9 }, () => result),
    ]);
    const row = summary
      .split("\n")
      .find((l) => l.startsWith("| https:"))!
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    assert.equal(row[1], "10");
    assert.match(row[2]!, /^10\.0%/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("user stop racing game-exit fault keeps cancelled status and ignores teardown errors", async () => {
  const dir = await temporaryDirectory("runner-stop-race-");
  try {
    const h = makeHarness(dir, { judgeIntervalMs: 60000 }, (game) => {
      game.close = async () => {
        game.closed = true;
        game.emit("fault", new Error("Hacknet exited (code=1) during close."));
      };
      game.bridge = {
        call: async () => {
          if (game.closed) throw new Error("Bridge closed.");
          return judgeValue(game.runDir!);
        },
      };
    });
    h.rpc.stopError = new Error("Pi RPC stopped.");
    const running = phaseGate(h.controller, "RUNNING");
    const runPromise = h.run();
    await withTimeout(running.promise, 4000, "RUNNING");
    h.controller.stop();
    const result = await withTimeout(runPromise, 4000, "cancelled result");
    assert.equal(result.status, "cancelled");
    assert.equal(result.error, undefined);
    const persisted = await readJsonl(h.resultsFile);
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0]!.status, "cancelled");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("judge victory yields success with error undefined despite teardown rejections, and judge calls never overlap", async () => {
  const dir = await temporaryDirectory("runner-win-");
  try {
    let inFlight = 0;
    let maxInFlight = 0;
    let judgeCalls = 0;
    const h = makeHarness(dir, { judgeIntervalMs: 10 }, (game) => {
      game.bridge = {
        call: async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          judgeCalls++;
          const callNumber = judgeCalls;
          await delay(15);
          inFlight--;
          if (callNumber === 1)
            return judgeValue(game.runDir!, { gameTimeMs: 5000 });
          if (callNumber === 2)
            return judgeValue(game.runDir!, {
              completed: true,
              victory: true,
              victoryGameTimeMs: 43210,
              gameTimeMs: 9000,
              milestones: { tutorialDone: true, missionsFinished: 30, victory: true },
            });
          throw new Error("Bridge closed.");
        },
      };
    });
    h.rpc.stopError = new Error("Pi RPC stopped.");
    const running = phaseGate(h.controller, "RUNNING");
    const runPromise = h.run();
    await withTimeout(running.promise, 4000, "RUNNING");
    for (let i = 0; i < 25; i++)
      h.rpc.emitRecord({
        type: "tool_execution_end",
        toolCallId: `t-${i}`,
        toolName: "hn_cmd",
        isError: false,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    const result = await withTimeout(runPromise, 4000, "success result");
    assert.equal(result.status, "success");
    assert.equal(result.score, 1);
    assert.equal(result.error, undefined);
    assert.equal(result.milestones.victory, true);
    assert.equal(maxInFlight, 1, `expected single-flight judge, max=${maxInFlight}`);
    assert.equal(result.victoryGameTimeMs, 43210);
    assert.equal(result.gameTimeMs, 4000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("hn_give_up final judge check overrides give_up on victory or yields gave_up with partial score", async () => {
  const dir = await temporaryDirectory("runner-giveup-");
  try {
    const h1 = makeHarness(dir, { judgeIntervalMs: 60000 }, (game) => {
      game.bridge = {
        call: async (_m, params) =>
          judgeValue(
            game.runDir!,
            params?.detailed
              ? {
                  completed: true,
                  victory: true,
                  milestones: {
                    tutorialDone: true,
                    missionsFinished: 30,
                    victory: true,
                  },
                }
              : {
                  milestones: {
                    tutorialDone: true,
                    missionsFinished: 2,
                    victory: false,
                  },
                },
          ),
      };
    });
    const running1 = phaseGate(h1.controller, "RUNNING");
    const run1 = h1.run();
    await withTimeout(running1.promise, 4000, "RUNNING 1");
    h1.rpc.emitRecord({
      type: "tool_execution_end",
      toolCallId: "give-up-1",
      toolName: "hn_give_up",
      isError: false,
      result: { details: { benchStatus: "gave_up" }, content: [] },
    });
    h1.rpc.emitRecord({ type: "agent_settled" });
    const r1 = await withTimeout(run1, 4000, "give_up victory result");
    assert.equal(r1.status, "success");
    assert.equal(r1.score, 1);

    const h2 = makeHarness(path.join(dir, "b"), { judgeIntervalMs: 60000 }, (game) => {
      game.bridge = {
        call: async () =>
          judgeValue(game.runDir!, {
            milestones: { tutorialDone: true, missionsFinished: 10, victory: false },
          }),
      };
    });
    const running2 = phaseGate(h2.controller, "RUNNING");
    const run2 = h2.run();
    await withTimeout(running2.promise, 4000, "RUNNING 2");
    h2.rpc.emitRecord({
      type: "tool_execution_end",
      toolCallId: "give-up-2",
      toolName: "hn_give_up",
      isError: false,
      result: { details: { benchStatus: "gave_up" }, content: [] },
    });
    h2.rpc.emitRecord({ type: "agent_settled" });
    const r2 = await withTimeout(run2, 4000, "gave_up partial result");
    assert.equal(r2.status, "gave_up");
    assert.equal(r2.score, 0.3);
    const promptsAfterGiveUp = h2.rpc.requests.filter(
      (r) =>
        r.type === "prompt" &&
        typeof r.fields.message === "string" &&
        r.fields.message.startsWith("Continue playing"),
    );
    assert.equal(promptsAfterGiveUp.length, 0, "no auto-nudge after give_up");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("transient judge errors, stats RPC failures and journal failures are non-fatal; 6 consecutive judge errors fail", async () => {
  const dir = await temporaryDirectory("runner-nonfatal-");
  try {
    let mode: "initial-flake" | "healthy" | "broken" = "initial-flake";
    let failuresLeft = 5;
    let judgeCalls = 0;
    const judgeSettled = () => Promise.withResolvers<void>();
    let notifyJudge = judgeSettled();
    const statsCalled = Promise.withResolvers<void>();

    const h = makeHarness(
      dir,
      { judgeIntervalMs: 60000, statsIntervalMs: 5 },
      (game) => {
        game.beforeReturn = async (folder) => {
          // Force Journal appendFile to fail with EISDIR for the whole run.
          await mkdir(path.join(folder, "events.jsonl"), { recursive: true });
        };
        game.bridge = {
          call: async () => {
            judgeCalls++;
            try {
              if (mode === "initial-flake" && failuresLeft > 0) {
                failuresLeft--;
                throw new Error("HTTP 500 transient judge hiccup");
              }
              if (mode === "broken") throw new Error("bridge pipe dead");
              return judgeValue(game.runDir!, {
                milestones: { tutorialDone: true, missionsFinished: 3, victory: false },
              });
            } finally {
              const n = notifyJudge;
              notifyJudge = judgeSettled();
              n.resolve();
            }
          },
        };
      },
    );
    h.rpc.onRequest = async (type) => {
      if (type === "get_session_stats") {
        statsCalled.resolve();
        throw new Error("stats RPC broken");
      }
      return type === "prompt" ? { disposition: "started" } : {};
    };
    const running = phaseGate(h.controller, "RUNNING");
    const runPromise = h.run();
    await withTimeout(running.promise, 4000, "RUNNING");
    await withTimeout(statsCalled.promise, 2000, "stats poll fired");
    assert.equal(h.controller.snapshot.status, undefined);

    // 5 consecutive judge failures (less than threshold 6) then a healthy poll.
    for (let i = 0; i < 5; i++) {
      const gate = notifyJudge.promise;
      h.rpc.emitRecord({
        type: "tool_execution_end",
        toolCallId: `fail-${i}`,
        toolName: "hn_cmd",
        isError: true,
        result: { content: [] },
      });
      await withTimeout(gate, 2000, "failed judge call");
    }
    {
      const gate = notifyJudge.promise;
      h.rpc.emitRecord({
        type: "tool_execution_end",
        toolCallId: "healthy-1",
        toolName: "hn_cmd",
        isError: false,
        result: { content: [] },
      });
      await withTimeout(gate, 2000, "healthy judge call");
    }
    assert.equal(h.controller.snapshot.status, undefined);
    assert.equal(mode, "initial-flake");
    mode = "broken";

    // Now 6 consecutive failures must finish infra_error.
    for (let i = 0; i < 5; i++) {
      const gate = notifyJudge.promise;
      h.rpc.emitRecord({
        type: "tool_execution_end",
        toolCallId: `dead-${i}`,
        toolName: "hn_cmd",
        isError: false,
        result: { content: [] },
      });
      await withTimeout(gate, 2000, `dead judge call ${i}`);
      assert.equal(h.controller.snapshot.status, undefined);
    }
    const sixth = notifyJudge.promise;
    h.rpc.emitRecord({
      type: "tool_execution_end",
      toolCallId: "dead-5",
      toolName: "hn_cmd",
      isError: false,
      result: { content: [] },
    });
    await withTimeout(sixth, 2000, "6th judge failure");

    const result = await withTimeout(runPromise, 4000, "infra_error result");
    assert.equal(result.status, "infra_error");
    assert.match(result.error ?? "", /Bridge judge unavailable/);
    assert.equal(result.score, 0.16); // milestones from last healthy judge preserved
    assert.ok(judgeCalls >= 12);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("preflight failure and pre-start cancel return RunResult without touching results.jsonl, and mutex released", async () => {
  const dir = await temporaryDirectory("runner-preflight-");
  try {
    const h1 = makeHarness(path.join(dir, "a"), {
      testProviderFn: async () => {
        throw new Error("401 invalid api key");
      },
    });
    const r1 = await h1.run();
    assert.equal(r1.status, "preflight_failed");
    assert.equal(r1.score, 0);
    assert.equal(r1.wallMs, 0);
    assert.match(r1.error ?? "", /401 invalid api key/);
    assert.equal(await exists(h1.resultsFile), false);
    assert.equal(h1.mutexReleased(), true);
    assert.equal(h1.rpc.started, false);

    const setupStarted = Promise.withResolvers<void>();
    const setupGate = Promise.withResolvers<void>();
    const h2 = makeHarness(path.join(dir, "b"), {
      prepareGameFn: async () => {
        setupStarted.resolve();
        await setupGate.promise;
      },
    });
    const r2Promise = h2.run();
    await withTimeout(setupStarted.promise, 2000, "setup start");
    h2.controller.stop();
    setupGate.resolve();
    const r2 = await withTimeout(r2Promise, 4000, "cancelled setup result");
    assert.equal(r2.status, "cancelled");
    assert.equal(r2.score, 0);
    assert.equal(await exists(h2.resultsFile), false);
    assert.equal(h2.rpc.started, false);
    assert.equal(h2.mutexReleased(), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("effective jail thinking recorded in thinking, provenance populated, startup time excluded from wallMs", async () => {
  const dir = await temporaryDirectory("runner-prov-");
  try {
    const h = makeHarness(
      dir,
      {
        judgeIntervalMs: 10,
        testProviderFn: async () => {
          // Integration timing test deliberately exercises real setup/boot delays.
          await delay(40);
          return "Connected: READY";
        },
        createJailFn: async (_c, runDir, _k, _p, token) => {
          assert.equal(token, h.game.playerToken);
          return {
            args: [],
            env: {},
            cwd: runDir,
            thinking: "off",
            nonce: "nonce-1",
          };
        },
      },
      (game) => {
        game.startDelayMs = 40;
        game.bridge = {
          call: async () =>
            judgeValue(game.runDir!, { gameTimeMs: 20000 }),
        };
      },
    );
    h.rpc.onRequest = async (type, fields) => {
      if (type === "prompt" && String(fields.message).startsWith("Complete the ORIGINAL")) {
        setImmediate(() => {
          // Next judge poll sees verified victory right after turn 1 starts.
          h.game.bridge = {
            call: async () =>
              judgeValue(h.game.runDir!, {
                completed: true,
                victory: true,
                milestones: { tutorialDone: true, missionsFinished: 30, victory: true },
              }),
          };
        });
        return { disposition: "started" };
      }
      return type === "prompt" ? { disposition: "started" } : {};
    };
    const config = { ...defaults(), thinking: "high" as const };
    const result = await withTimeout(
      h.controller.run(config, "sk-test-key"),
      4000,
      "fast victory",
    );
    assert.equal(result.status, "success");
    assert.equal(result.thinking, "off");
    assert.equal(result.goal, BENCHMARK_GOAL);
    assert.ok((result.harnessStartupMs ?? 0) >= 60);
    assert.ok(result.wallMs < (result.harnessStartupMs ?? 0));
    assert.ok(result.provenance?.harnessSpec);
    assert.ok((result.provenance?.harnessSpec.length ?? 0) > 20);
    assert.ok(result.provenance?.content);
    assert.equal(result.contextWindow, config.contextWindow);
    assert.equal(result.maxOutputTokens, config.maxOutputTokens);
    assert.deepEqual(result.gameWindow, {
      width: config.gameWindowWidth,
      height: config.gameWindowHeight,
      fullscreen: config.gameFullscreen,
    });

    await assert.rejects(
      h.controller.run(config, "sk-test-key"),
      /single-use/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("provider tokens are redacted from errors and journal never leaks player or control token", async () => {
  const dir = await temporaryDirectory("runner-redact-");
  try {
    const h = makeHarness(dir, { judgeIntervalMs: 60000 });
    const running = phaseGate(h.controller, "RUNNING");
    const runPromise = h.run();
    await withTimeout(running.promise, 4000, "RUNNING");
    h.rpc.emit("fault", new Error(`pipe died ${h.game.token} and ${h.game.playerToken}`));
    const result = await withTimeout(runPromise, 4000, "fault result");
    assert.equal(result.status, "infra_error");
    assert.ok(!result.error?.includes(h.game.token));
    assert.ok(!result.error?.includes(h.game.playerToken));
    assert.ok(result.error?.includes("[REDACTED]"));

    h.rpc.emitRecord({ type: "note", token: h.game.playerToken });
    // Allow async journal chain to flush via a clean append on close (already closed here).
    const eventsPath = path.join(h.game.runDir!, "events.jsonl");
    const text = await readFile(eventsPath, "utf8").catch(() => "");
    assert.ok(!text.includes(h.game.playerToken));
    assert.ok(!text.includes(h.game.token));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("save-root outside run folder fails closed as isolation violation", async () => {
  const dir = await temporaryDirectory("runner-saveroot-");
  try {
    let calls = 0;
    const h = makeHarness(dir, { judgeIntervalMs: 15 }, (game) => {
      game.bridge = {
        call: async () => {
          calls++;
          return judgeValue(game.runDir!, {
            saveRoot: calls === 1 ? path.join(game.runDir!, "accounts") : dir,
          });
        },
      };
    });
    const result = await withTimeout(h.run(), 4000, "isolation violation");
    assert.equal(result.status, "infra_error");
    assert.match(result.error ?? "", /Save-root isolation mismatch/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("report() tolerates corrupt and non-object JSONL lines and reports skipped count", async () => {
  const dir = await temporaryDirectory("report-corrupt-");
  try {
    const file = path.join(dir, "results.jsonl");
    const good = (status: string, score: number) =>
      JSON.stringify({
        runId: "r1",
        status,
        score,
        model: "m",
        api: "openai-completions",
        endpoint: "https://corrupt-test.example/v1",
        startedAt: "2026-01-01T00:00:00Z",
        wallMs: 1000,
        steps: 1,
        errors: 0,
        tokens: 10,
        llmMs: 5,
        toolMs: 5,
        knowledge: "L1",
        observation: "text",
        goal: "g",
        demo: false,
        thinking: "off",
      });
    await writeFile(
      file,
      [
        good("success", 1),
        "{not valid json",
        "null",
        "[1,2]",
        good("game_over", 0.2),
        "",
      ].join("\n"),
    );
    const text = await report(file);
    assert.match(text, /Skipped 3 corrupt lines/);
    const row = text
      .split("\n")
      .find((l) => l.startsWith("| https://corrupt-test.example"))!
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    assert.equal(row[1], "2");
    assert.match(row[2]!, /^50\.0%/);
    const leaderboard = await readFile(path.join(dir, "leaderboard.md"), "utf8");
    assert.equal(leaderboard, text);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
