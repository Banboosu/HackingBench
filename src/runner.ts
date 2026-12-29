import { EventEmitter } from "node:events";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { RUNTIME, gameWindow, writeJson, type BenchConfig } from "./config.js";
import { inspect, type Environment } from "./environment.js";
import { prepareGame } from "./game/setup.js";
import { GameSession } from "./game/session.js";
import type { GameWindow } from "./game/display.js";
import type { JudgeResult } from "./game/protocol.js";
import {
  BENCHMARK_GOAL,
  computeMilestoneScore,
  parseGameOverMarker,
  type GameOverMarker,
  type GameOverReason,
  type MatrixRunTag,
  type MilestoneState,
  type TokenUsageTotals,
  type RunPhase,
  type RunResult,
  type RunSnapshot,
  type RunStatus,
} from "./core/benchmark.js";
import { computeContentManifestHash, computeHarnessSpecHash } from "./core/spec.js";
import { PLAYER_TOOLS, assertNoLinks, redact, within } from "./core/safety.js";
import { runtimeDescription } from "./core/runtime.js";
import { RunStats } from "./core/stats.js";
import {
  ProviderRecovery,
  RESUME_PROMPT,
  ResumeRejectedError,
  type ProviderErrorKind,
} from "./core/recovery.js";
import { OutputThroughput } from "./core/throughput.js";
import { Journal } from "./core/journal.js";
import { PiRpc } from "./pi/rpc.js";
import { createJail, resolvePlayerModelSpec } from "./pi/jail.js";
import { acquireGameMutex, assignPidToProcessJob } from "./core/ownership.js";
import { testProvider } from "./provider.js";

export type {
  RunResult,
  RunStatus,
  RunPhase,
  RunSnapshot,
  MilestoneState,
  GameOverReason,
  RunProvenance,
} from "./core/benchmark.js";

export interface PlayerModelSpecLike {
  reasoning: boolean;
  thinking: BenchConfig["thinking"];
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
}

export interface JailLike {
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  thinking?: string;
  nonce?: string;
}

export interface BridgeLike {
  call(
    method: string,
    params?: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<JudgeResult>;
}

export interface GameSessionLike extends EventEmitter {
  token: string;
  playerToken?: string;
  pipe: string;
  pid?: number | undefined;
  bridge?: BridgeLike | undefined;
  start(
    runDir: string,
    window: GameWindow,
    signal?: AbortSignal,
    options?: { skipIntro?: boolean },
  ): Promise<unknown>;
  close(): Promise<void>;
}

export interface RpcLike extends EventEmitter {
  pid?: number | undefined;
  start(
    executable: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ): void;
  request<T = unknown>(
    type: string,
    fields?: Record<string, unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T>;
  stop(): Promise<void>;
}

export interface MutexLike {
  release(): void | Promise<void>;
}

export interface RunnerDependencies {
  inspectFn: (config: BenchConfig, signal?: AbortSignal) => Promise<Environment>;
  prepareGameFn: (
    config: BenchConfig,
    log: (s: string) => void,
    options?: { externalGameLock?: boolean },
  ) => Promise<void>;
  testProviderFn: (
    config: BenchConfig,
    key: string,
    pi: string,
    signal?: AbortSignal,
  ) => Promise<string>;
  createGameSession: () => GameSessionLike;
  createRpc: () => RpcLike;
  createJailFn: (
    config: BenchConfig,
    runDir: string,
    key: string,
    pipe: string,
    token: string,
    modelSpec?: PlayerModelSpecLike,
  ) => Promise<JailLike>;
  resolveModelSpecFn: (config: BenchConfig) => Promise<PlayerModelSpecLike>;
  acquireMutexFn: (options?: { timeoutMs?: number }) => Promise<MutexLike>;
  assignJobFn: (pid: number | undefined) => void;
  runtimeDir?: string;
  resultsFile?: string;
  paths?: { runtime?: string; resultsFile?: string };
  judgeIntervalMs: number;
  metricsIntervalMs: number;
  statsIntervalMs: number;
  judgeTimeoutMs: number;
  judgeMaxErrors: number;
}


function rec(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const CLEANUP_PROMPT =
  "Continue playing toward the campaign ending. Use the game tools; if unable to continue, call hn_give_up.";

export class RunController extends EventEmitter {
  private readonly deps: RunnerDependencies;
  private cancellation = new AbortController();
  private started = false;
  private phase: RunPhase = "IDLE";
  private activity = "idle";
  private rpc?: RpcLike;
  private game?: GameSessionLike;
  private stoppedAt?: number;
  private stopping?: RunStatus;
  private error?: string;
  private gameOverReason?: GameOverReason;
  private wake?: () => void;
  private recovery?: ProviderRecovery;
  private stats?: RunStats;
  private harnessStartupMs?: number;
  private gameTimeMs?: number;
  private victoryGameTimeMs?: number;
  private milestones: MilestoneState = {
    tutorialDone: false,
    missionsFinished: 0,
    victory: false,
  };
  private lastJudge?: JudgeResult;
  private pendingGiveUp = false;
  private handshakeDone = false;
  private attemptStarted = false;
  private toolStarts = new Map<string, number>();
  private llmMs = 0;
  private toolMs = 0;
  private thinkingSince?: number;
  private thinkingTurnInCompaction = false;
  private inCompaction = false;
  private localTokens = 0;
  private localUsage: TokenUsageTotals = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  private sawUsageTokens = false;
  private throughput = new OutputThroughput();
  private timers = new Set<NodeJS.Timeout>();

  constructor(deps: Partial<RunnerDependencies> = {}) {
    super();
    this.deps = {
      inspectFn: deps.inspectFn ?? ((config, signal) => inspect(config, signal)),
      prepareGameFn: deps.prepareGameFn ?? prepareGame,
      testProviderFn: deps.testProviderFn ?? testProvider,
      createGameSession: deps.createGameSession ?? (() => new GameSession()),
      createRpc: deps.createRpc ?? (() => new PiRpc()),
      createJailFn: deps.createJailFn ?? createJail,
      resolveModelSpecFn: deps.resolveModelSpecFn ?? resolvePlayerModelSpec,
      acquireMutexFn: deps.acquireMutexFn ?? ((o) => acquireGameMutex(o)),
      assignJobFn: deps.assignJobFn ?? assignPidToProcessJob,
      runtimeDir: deps.runtimeDir,
      resultsFile: deps.resultsFile,
      paths: deps.paths,
      judgeIntervalMs: deps.judgeIntervalMs ?? 750,
      metricsIntervalMs: deps.metricsIntervalMs ?? 250,
      statsIntervalMs: deps.statsIntervalMs ?? 5000,
      judgeTimeoutMs: deps.judgeTimeoutMs ?? 5000,
      judgeMaxErrors: deps.judgeMaxErrors ?? 6,
    };
  }

  get paused(): boolean {
    return this.recovery?.paused ?? false;
  }

  get snapshot(): RunSnapshot {
    const now = this.stoppedAt ?? performance.now();
    const llmLive =
      this.llmMs +
      (this.thinkingSince !== undefined && !this.thinkingTurnInCompaction
        ? Math.max(0, now - this.thinkingSince)
        : 0);
    const recoverySnap = this.recovery?.snapshot() ?? {
      providerPauses: 0,
      providerPauseMs: 0,
    };
    return {
      phase: this.phase,
      activity: this.activity,
      paused: this.paused,
      ...(this.stopping ? { status: this.stopping } : {}),
      wallMs:
        this.stats && this.attemptStarted
          ? Math.max(0, now - this.stats.started)
          : 0,
      steps: this.stats?.steps ?? 0,
      errors: this.stats?.errors ?? 0,
      tokens: this.stats?.tokens ?? 0,
      llmMs: llmLive,
      toolMs: this.toolMs,
      ...(this.gameTimeMs !== undefined ? { gameTimeMs: this.gameTimeMs } : {}),
      milestones: { ...this.milestones },
      ...recoverySnap,
      ...this.throughput.snapshot(),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  async resume(): Promise<void> {
    if (!this.recovery || this.stopping)
      throw new Error(
        "No live paused run. /retry cannot reopen a finished attempt.",
      );
    await this.recovery.resume();
  }

  stop(): void {
    // Record user cancellation synchronously before any process teardown can
    // emit a competing game-exit fault or RPC failure.
    this.finish("cancelled");
    this.cancellation.abort();
  }

  /**
   * Terminate a live attempt as an infrastructure failure (excluded from pass-rate
   * denominators) rather than as an operator cancellation. If the model has not
   * started yet, finish() classifies it as preflight_failed.
   */
  failInfrastructure(reason: string): void {
    if (this.stopping) return;
    this.finish("infra_error", String(reason || "Infrastructure failure").slice(0, 2000));
    this.cancellation.abort();
  }

  private finish(
    status: RunStatus,
    reasonError?: string,
    gameOverReason?: GameOverReason,
  ): void {
    if (this.stopping) return;
    if (this.phase !== "DEMO" && !this.attemptStarted)
      status = status === "cancelled" ? "cancelled" : "preflight_failed";
    this.stopping = status;
    this.stoppedAt = performance.now();
    if (reasonError && !this.error) this.error = reasonError;
    if (gameOverReason && !this.gameOverReason)
      this.gameOverReason = gameOverReason;
    this.clearTimers();
    this.throughput.discard();
    this.recovery?.close();
    if (this.phase !== "DEMO") {
      this.phase = "STOPPING";
      this.emit("phase", "STOPPING");
    }
    this.emitMetrics();
    this.wake?.();
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
  }

  private trackTimer(timer: NodeJS.Timeout): void {
    this.timers.add(timer);
    if (this.stopping) clearInterval(timer);
  }

  private setPhase(phase: RunPhase, activity?: string): void {
    this.phase = phase;
    if (activity !== undefined) this.activity = activity;
    this.emit("phase", phase);
    if (activity !== undefined) this.emit("activity", activity);
    this.emitMetrics();
  }

  private emitMetrics(): void {
    const s = this.snapshot;
    this.emit("metrics", {
      wallMs: s.wallMs,
      steps: s.steps,
      errors: s.errors,
      tokens: s.tokens,
      llmMs: s.llmMs,
      toolMs: s.toolMs,
      ...(s.gameTimeMs !== undefined ? { gameTimeMs: s.gameTimeMs } : {}),
      milestones: s.milestones,
      providerPauses: s.providerPauses,
      providerPauseMs: s.providerPauseMs,
      ...(s.outputTokens !== undefined ? { outputTokens: s.outputTokens } : {}),
      ...(s.generationMs !== undefined ? { generationMs: s.generationMs } : {}),
      ...(s.outputTps !== undefined ? { outputTps: s.outputTps } : {}),
      ...(s.tpsSamples !== undefined ? { tpsSamples: s.tpsSamples } : {}),
    });
    this.emit("state", s);
  }

  private log(message: string): void {
    this.emit("log", message);
  }

  async run(
    config: BenchConfig,
    key: string,
    demo = false,
    options?: { runId?: string; matrix?: MatrixRunTag },
  ): Promise<RunResult> {
    if (this.started)
      throw new Error(
        "RunController instances are single-use; create a new RunController per attempt.",
      );
    this.started = true;
    if (options?.runId !== undefined) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(options.runId))
        throw new Error(`Invalid runId format: ${JSON.stringify(options.runId)}`);
    }
    if (demo) return this.demo(config);

    const runStartPerf = performance.now();
    const startedAt = new Date().toISOString();
    const runId =
      options?.runId ??
      (new Date().toISOString().replace(/[:.]/g, "-") +
        "-" +
        randomUUID().slice(0, 8));
    const runtimeDir =
      this.deps.runtimeDir ?? this.deps.paths?.runtime ?? RUNTIME;
    const resultsFile =
      this.deps.resultsFile ??
      this.deps.paths?.resultsFile ??
      path.join(runtimeDir, "results.jsonl");
    const folder = path.join(runtimeDir, "runs", runId);
    const signal = this.cancellation.signal;
    const secretList = () => [
      key,
      this.game?.token ?? "",
      this.game?.playerToken ?? "",
    ];
    const safeLog = (s: string) => this.log(redact(s, secretList()));
    const finishedGate = Promise.withResolvers<void>();
    this.wake = finishedGate.resolve;
    this.phase = "IDLE";

    let mutex: MutexLike | undefined;
    let journal: Journal | undefined;
    let journalWarned = false;
    let folderCreated = false;
    let game: GameSessionLike | undefined;
    let rpc: RpcLike | undefined;
    let provenance: RunResult["provenance"];
    let effectiveThinking: string = config.thinking;
    let lastProviderError = "";
    let consecutiveJudgeErrors = 0;
    let judgeInFlight: Promise<JudgeResult | null> | undefined;
    let statsInFlight = false;
    let autoContinueInFlight = false;
    let gameTimeBaseMs: number | undefined;
    let ready = false;
    const readyGate = Promise.withResolvers<void>();
    let modelSpec: PlayerModelSpecLike | undefined;
    const harnessSpecPromise = computeHarnessSpecHash(config).catch(
      () => "unknown",
    );
    let marker: Record<string, unknown> = {};

    const record = (file: "events.jsonl" | "commands.jsonl", value: unknown) => {
      try {
        journal?.append(file, value);
      } catch (e) {
        if (!journalWarned) {
          journalWarned = true;
          safeLog(`Journal write failed: ${(e as Error).message}`);
        }
      }
    };

    const runJudge = (
      forceFresh = false,
      timeoutMs = this.deps.judgeTimeoutMs,
    ): Promise<JudgeResult | null> => {
      if (this.stopping) return Promise.resolve(null);
      if (judgeInFlight) return judgeInFlight;
      const bridge = game?.bridge;
      if (!bridge) return Promise.resolve(null);
      const task = (async (): Promise<JudgeResult | null> => {
        try {
          const value = await bridge.call(
            "bench.judge",
            forceFresh ? { detailed: true } : {},
            undefined,
            timeoutMs,
          );
          if (this.stopping) return null;
          if (!value || typeof value !== "object") return null;
          if (
            typeof value.saveRoot === "string" &&
            value.saveRoot.length > 0 &&
            !within(folder, value.saveRoot)
          ) {
            this.finish(
              "infra_error",
              "Save-root isolation mismatch during run.",
            );
            return value;
          }
          consecutiveJudgeErrors = 0;
          const m = rec(value.milestones);
          this.milestones = {
            tutorialDone: m?.tutorialDone === true,
            missionsFinished:
              typeof m?.missionsFinished === "number" &&
              Number.isFinite(m.missionsFinished)
                ? Math.max(0, Math.floor(m.missionsFinished))
                : 0,
            victory: m?.victory === true,
          };
          if (typeof value.gameTimeMs === "number") {
            if (gameTimeBaseMs === undefined)
              gameTimeBaseMs = value.gameTimeMs;
            this.gameTimeMs = Math.max(
              0,
              Math.round(value.gameTimeMs - gameTimeBaseMs),
            );
          }
          if (typeof value.victoryGameTimeMs === "number")
            this.victoryGameTimeMs = value.victoryGameTimeMs;
          this.lastJudge = value;
          if (value.completed || value.victory) {
            this.milestones = { ...this.milestones, victory: true };
            this.finish("success");
          } else if (value.gameOver) {
            this.finish(
              "game_over",
              undefined,
              value.gameOverReason ?? "unknown",
            );
          }
          return value;
        } catch (e) {
          if (this.stopping) return null;
          consecutiveJudgeErrors++;
          const message = redact(
            e instanceof Error ? e.message : String(e),
            secretList(),
          );
          record("events.jsonl", {
            type: "judge_error",
            error: message,
            consecutive: consecutiveJudgeErrors,
          });
          if (consecutiveJudgeErrors >= this.deps.judgeMaxErrors)
            this.finish(
              "infra_error",
              `Bridge judge unavailable: ${message}`,
            );
          return null;
        }
      })();
      judgeInFlight = task.finally(() => {
        judgeInFlight = undefined;
      });
      return judgeInFlight;
    };

    const handleGameExit = async (e: Error) => {
      if (this.stopping) return;
      let gameOverMarker: GameOverMarker | null = null;
      try {
        gameOverMarker = parseGameOverMarker(
          JSON.parse(
            await readFile(path.join(folder, "game-over.json"), "utf8"),
          ),
        );
      } catch {
        // Marker may be absent when the game died before a trace/crash latch.
      }
      if (this.stopping) return;
      if (this.lastJudge?.completed || this.lastJudge?.victory) {
        this.milestones = { ...this.milestones, victory: true };
        this.finish("success");
        return;
      }
      if (gameOverMarker || this.lastJudge?.gameOver) {
        this.finish(
          "game_over",
          undefined,
          gameOverMarker?.reason ??
            this.lastJudge?.gameOverReason ??
            "unknown",
        );
      } else {
        this.finish(
          "infra_error",
          redact(e.message || "Game exited unexpectedly.", secretList()),
        );
      }
    };

    try {
      mutex = await this.deps.acquireMutexFn({ timeoutMs: 0 });
      signal.throwIfAborted();

      try {
        modelSpec = await this.deps.resolveModelSpecFn(config);
        effectiveThinking = modelSpec.thinking;
      } catch {
        // Keep config thinking if catalog resolution fails; createJail resolves its own fallback.
      }
      signal.throwIfAborted();

      this.setPhase("PREFLIGHT", "inspecting environment");
      const env = await this.deps.inspectFn(config, signal);
      signal.throwIfAborted();
      if (env.problems.length) throw new Error(env.problems.join("\n"));
      if (!key)
        throw new Error(
          "No API key: use native /login in the HackingBench control deck first.",
        );
      if (!env.pi) throw new Error("pi executable was not found.");
      safeLog("Checking model connectivity through isolated pi (no tools)…");
      safeLog(await this.deps.testProviderFn(config, key, env.pi, signal));
      signal.throwIfAborted();

      this.setPhase("SETUP", "preparing game");
      await this.deps.prepareGameFn(config, safeLog, {
        externalGameLock: true,
      });
      signal.throwIfAborted();
      if (this.stopping) throw new Error(this.error ?? "Run stopped during setup.");

      await mkdir(runtimeDir, { recursive: true });
      await assertNoLinks(runtimeDir, runtimeDir);
      await mkdir(path.join(runtimeDir, "runs"), { recursive: true });
      await assertNoLinks(runtimeDir, folder);
      await mkdir(folder, { recursive: true });
      folderCreated = true;
      await writeJson(path.join(folder, "config.json"), config);

      game = this.deps.createGameSession();
      this.game = game;
      journal = new Journal(folder, secretList(), (err) => {
        if (journalWarned) return;
        journalWarned = true;
        safeLog(`Journal write failed (continuing run): ${err.message}`);
      });
      game.on("diagnostic", (text) =>
        record("events.jsonl", { type: "game_log", text }),
      );
      game.on("fault", (err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        void handleGameExit(error);
      });

      this.setPhase("BOOTING", "starting game");
      safeLog(
        "Starting project game copy; personal Steam instance is not used or stopped.",
      );
      const initial = await game.start(
        folder,
        gameWindow(config),
        signal,
        { skipIntro: config.skipIntro },
      );
      this.deps.assignJobFn(game.pid);
      signal.throwIfAborted();
      if (this.stopping) throw new Error(this.error ?? "Game stopped during boot.");

      try {
        marker =
          rec(
            JSON.parse(
              await readFile(
                path.join(runtimeDir, "game", ".hackingbench-install.json"),
                "utf8",
              ),
            ),
          ) ?? {};
      } catch {
        marker = {};
      }

      this.setPhase("HANDSHAKE", "starting isolated player");
      const jail = await this.deps.createJailFn(
        config,
        folder,
        key,
        game.pipe,
        game.playerToken ?? game.token,
        modelSpec,
      );
      if (jail.thinking) effectiveThinking = jail.thinking;

      this.recovery = new ProviderRecovery({
        restart: async () => {
          if (this.stopping || signal.aborted)
            throw new Error("Run is stopping.");
          const activeRpc = this.rpc;
          if (!activeRpc) throw new Error("Player RPC is not running.");
          try {
            const accepted = rec(
              await activeRpc.request(
                "prompt",
                { message: RESUME_PROMPT },
                15000,
              ),
            );
            const disposition = accepted?.disposition;
            if (disposition === "started" || disposition === "queued") {
              lastProviderError = "";
              return;
            }
            throw new ResumeRejectedError(
              `Resume prompt was not started (disposition: ${String(disposition ?? "unknown")}).`,
            );
          } catch (error) {
            if (error instanceof ResumeRejectedError) throw error;
            // Prompt timeout/transport failure is ambiguous: disambiguate via
            // get_state rather than blindly replaying a possibly live prompt.
            const state = rec(
              await activeRpc
                .request("get_state", {}, 3000)
                .catch(() => undefined),
            );
            if (!state) {
              const message = redact(
                error instanceof Error ? error.message : String(error),
                secretList(),
              );
              this.finish("infra_error", message);
              throw error;
            }
            if (state.isStreaming === true) {
              lastProviderError = "";
              return;
            }
            throw new ResumeRejectedError(
              error instanceof Error ? error.message : String(error),
            );
          }
        },
        paused: (reason, kind?: ProviderErrorKind) => {
          const message = redact(reason, secretList());
          record("events.jsonl", {
            type: "run_paused",
            reason: message,
            kind,
            ...this.recovery?.snapshot(),
          });
          this.phase = "PAUSED";
          this.activity = "paused";
          this.emit("phase", "PAUSED");
          this.emit("activity", "paused");
          this.emit("paused", message, kind);
          this.emitMetrics();
          const guidance =
            kind === "auth" || kind === "request"
              ? "This is a non-retryable auth/request error — fix credentials/request settings or /stop and start a fresh attempt (the game session keeps its original key). "
              : "";
          safeLog(
            `Model requests paused: ${message} ${guidance}Use /retry to continue this same session, or /stop. The game clock is still running.`,
          );
        },
        resumed: () => {
          record("events.jsonl", {
            type: "run_resumed",
            ...this.recovery?.snapshot(),
          });
          this.phase = "RUNNING";
          this.activity = "thinking";
          this.emit("phase", "RUNNING");
          this.emit("activity", "thinking");
          this.emit("resumed");
          this.emitMetrics();
          safeLog(
            "Resuming the same game and player session; completed tools are not replayed.",
          );
        },
        fatal: (e) => {
          this.finish("infra_error", redact(e.message, secretList()));
        },
        rejected: (e) => {
          if (this.stopping) return;
          record("events.jsonl", {
            type: "run_resume_rejected",
            error: redact(e.message, secretList()),
          });
          safeLog(
            `Resume prompt was not accepted: ${redact(e.message, secretList())} Session is still paused — use /retry to try again or /stop.`,
          );
          this.emitMetrics();
        },
      });

      rpc = this.deps.createRpc();
      this.rpc = rpc;
      const activeRpc = rpc;
      activeRpc.on("diagnostic", (s) =>
        record("events.jsonl", { type: "pi_diagnostic", text: s }),
      );
      activeRpc.on("fault", (e) => {
        if (this.stopping) return;
        this.finish(
          "infra_error",
          redact(e instanceof Error ? e.message : String(e), secretList()),
        );
      });
      activeRpc.on("record", (raw: unknown) => {
        const e = rec(raw);
        if (!e || typeof e.type !== "string") return;
        if (e.type !== "message_update") record("events.jsonl", e);
        if (
          e.type === "entry_appended" &&
          e.entry &&
          typeof e.entry === "object"
        ) {
          const entry = rec(e.entry);
          const data = rec(entry?.data);
          if (entry?.customType === "bench.ready" && data) {
            const expected: string[] = [
              ...PLAYER_TOOLS,
              ...(config.observation === "text+image" ? ["hn_screenshot"] : []),
            ];
            const actual = data.activeTools;
            const nonceOk =
              !jail.nonce ||
              typeof jail.nonce !== "string" ||
              data.nonce === jail.nonce;
            ready =
              data.protocol === 2 &&
              nonceOk &&
              Array.isArray(actual) &&
              actual.length === expected.length &&
              expected.every((name) => actual.includes(name));
            if (ready) readyGate.resolve();
          }
        }
        if (e.type === "extension_error") {
          this.finish(
            "infra_error",
            redact(String(e.error ?? "Player extension error."), secretList()),
          );
          return;
        }
        if (e.type === "message_start" && rec(e.message)?.role === "assistant") {
          this.thinkingSince = performance.now();
          this.thinkingTurnInCompaction = this.inCompaction;
          if (!this.thinkingTurnInCompaction) this.throughput.start();
          else this.throughput.discard();
          this.activity = "thinking";
          this.emit("reasoning", "");
          this.emit("assistant", "");
          this.emit("activity", "thinking");
          this.emitMetrics();
        }
        if (e.type === "message_update") {
          const delta = rec(e.assistantMessageEvent);
          if (delta?.type === "thinking_delta" && typeof delta.delta === "string")
            this.emit("reasoning", delta.delta);
          if (delta?.type === "text_delta" && typeof delta.delta === "string")
            this.emit("assistant", delta.delta);
        }
        if (e.type === "message_end" && rec(e.message)?.role === "assistant") {
          const message = rec(e.message)!;
          if (this.thinkingSince !== undefined) {
            if (!this.thinkingTurnInCompaction)
              // Gameplay assistant generation time only (excludes compaction turns).
              this.llmMs += Math.max(
                0,
                Math.min(performance.now(), this.stoppedAt ?? Infinity) -
                  this.thinkingSince,
              );
            this.thinkingSince = undefined;
          }
          if (this.stopping || this.thinkingTurnInCompaction)
            this.throughput.discard();
          else
            this.throughput.completeUsage(
              message.usage,
              ["stop", "length", "toolUse"].includes(String(message.stopReason)),
            );
          const usage = rec(message.usage);
          for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) {
            const v = usage?.[k];
            if (typeof v === "number" && Number.isFinite(v)) {
              this.localTokens += v;
              this.localUsage[k] += v;
              this.sawUsageTokens = true;
            }
          }
          if (this.stats)
            this.stats.tokens = Math.max(this.stats.tokens, this.localTokens);
          if (message.stopReason === "error")
            lastProviderError =
              typeof message.errorMessage === "string" && message.errorMessage
                ? message.errorMessage
                : "Provider error";
          else if (["stop", "length", "toolUse"].includes(String(message.stopReason)))
            lastProviderError = "";
          this.activity = "waiting for tools";
          this.emit("activity", "waiting for tools");
          this.emitMetrics();
        }
        if (e.type === "tool_execution_start") {
          if (typeof e.toolCallId === "string")
            this.toolStarts.set(e.toolCallId, performance.now());
          this.stats?.beginStep();
          this.emit("action", `${String(e.toolName)} ${JSON.stringify(e.args)}`);
          if (e.toolName === "hn_cmd")
            record("commands.jsonl", {
              toolCallId: e.toolCallId,
              args: e.args,
            });
        }
        if (e.type === "tool_execution_end") {
          const toolCallId =
            typeof e.toolCallId === "string" ? e.toolCallId : "";
          const startedTool = this.toolStarts.get(toolCallId);
          if (toolCallId) this.toolStarts.delete(toolCallId);
          this.toolMs +=
            typeof e.durationMs === "number" && Number.isFinite(e.durationMs)
              ? e.durationMs
              : startedTool !== undefined
                ? Math.max(0, performance.now() - startedTool)
                : 0;
          this.stats?.finishStep(e.isError === true);
          const result = rec(e.result);
          const content = result?.content;
          if (Array.isArray(content)) {
            const texts: string[] = [];
            for (const block of content) {
              const b = rec(block);
              if (b?.type === "text" && typeof b.text === "string")
                texts.push(b.text);
            }
            const output = texts.join("\n");
            if (output) this.emit("observation", output);
          }
          const details = rec(result?.details);
          if (details?.benchStatus === "gave_up" && !this.stopping) {
            this.pendingGiveUp = true;
            void (async () => {
              const finalJudge = await Promise.race([
                runJudge(true),
                delay(2000, null, { ref: false }),
              ]);
              if (this.stopping) return;
              if (finalJudge?.completed || finalJudge?.victory)
                this.finish("success");
              else this.finish("gave_up");
            })();
          } else if (!this.stopping) {
            void runJudge();
          }
          this.emitMetrics();
        }
        if (e.type === "compaction_start") this.inCompaction = true;
        if (e.type === "compaction_end") {
          this.inCompaction = false;
          if (typeof e.errorMessage === "string" && e.errorMessage)
            lastProviderError = e.errorMessage;
        }
        if (
          e.type === "auto_retry_end" &&
          e.success === false &&
          typeof e.finalError === "string" &&
          e.finalError
        )
          lastProviderError = e.finalError;
        if (
          e.type === "agent_settled" &&
          !this.stopping &&
          !this.pendingGiveUp &&
          this.handshakeDone
        ) {
          if (!this.recovery?.settled(lastProviderError)) return;
          if (
            this.lastJudge?.endingActive ||
            this.lastJudge?.gameOver ||
            this.lastJudge?.completed
          ) {
            this.activity = "ending sequence";
            this.emit("activity", "ending sequence");
            this.emitMetrics();
            return;
          }
          if (autoContinueInFlight) return;
          autoContinueInFlight = true;
          this.activity = "settled";
          this.emit("activity", "settled");
          this.emitMetrics();
          void activeRpc
            .request("prompt", { message: CLEANUP_PROMPT }, 15000)
            .then((res) => {
              const disposition = rec(res)?.disposition;
              if (disposition !== "handled" && !this.stopping)
                lastProviderError = "";
            })
            .catch(async (err) => {
              if (this.stopping) return;
              const alive = await activeRpc
                .request("get_state", {}, 3000)
                .then(() => true, () => false);
              if (this.stopping) return;
              if (!alive) {
                this.finish(
                  "infra_error",
                  redact(
                    err instanceof Error ? err.message : String(err),
                    secretList(),
                  ),
                );
              } else {
                record("events.jsonl", {
                  type: "auto_continue_error",
                  error: redact(
                    err instanceof Error ? err.message : String(err),
                    secretList(),
                  ),
                });
              }
            })
            .finally(() => {
              autoContinueInFlight = false;
            });
        }
      });

      signal.throwIfAborted();
      if (this.stopping)
        throw new Error(this.error ?? "Run stopped before pi startup.");
      activeRpc.start(env.pi, jail.args, { cwd: jail.cwd, env: jail.env });
      this.deps.assignJobFn(activeRpc.pid);
      await activeRpc.request("get_state", {}, 15000, signal);
      if (!ready) {
        const cmdAccepted = rec(
          await activeRpc.request(
            "prompt",
            { message: "/bench-status" },
            15000,
            signal,
          ),
        );
        const disposition = cmdAccepted?.disposition;
        if (disposition === "started" || disposition === "queued")
          throw new Error(
            "Pi player extension handshake failed: /bench-status was sent to the model instead of handled.",
          );
        if (!ready)
          await Promise.race([
            readyGate.promise,
            delay(5000, undefined, { ref: false }),
          ]);
      }
      if (!ready)
        throw new Error(
          "Pi player extension handshake failed; no model prompt was sent.",
        );
      this.handshakeDone = true;
      signal.throwIfAborted();
      if (this.stopping)
        throw new Error(
          this.error ?? "Run stopped before the initial model prompt.",
        );

      // Seed milestones and game-time baseline before turn 1 (non-fatal on error).
      await runJudge(false, 3000);
      signal.throwIfAborted();
      if (this.stopping)
        throw new Error(this.error ?? "Run stopped before model start.");

      const stats = new RunStats();
      this.stats = stats;
      this.harnessStartupMs = Math.max(0, stats.started - runStartPerf);
      provenance = {
        pi: env.piVersion ?? "unknown",
        runtime: env.runtime,
        pathfinder: String(marker.pathfinder ?? "unknown"),
        adapter: String(marker.adapterFingerprint ?? "unknown"),
        game: String(marker.gameSha256 ?? "unknown"),
        harnessSpec: await harnessSpecPromise,
        content:
          typeof marker.contentManifestHash === "string" &&
          marker.contentManifestHash
            ? marker.contentManifestHash
            : await computeContentManifestHash(path.join(RUNTIME, "game")).catch(
                () => "unknown",
              ),
      };

      let initialView: unknown = initial;
      const initialRec = rec(initial);
      if (initialRec && rec(initialRec.terminal)) {
        const term = rec(initialRec.terminal)!;
        if (Array.isArray(term.lines) && term.lines.length > 40)
          initialView = {
            ...initialRec,
            terminal: { ...term, lines: term.lines.slice(-40) },
          };
      }
      let initialJson = "{}";
      try {
        initialJson = JSON.stringify(initialView);
      } catch {
        initialJson = "{}";
      }
      const prompt = `Complete the ORIGINAL Hacknet campaign from a fresh account, including its tutorial. DLC content is installed, but this attempt's goal is the base campaign ending. There is no wall-clock, tool-call or token limit; continue until the campaign ending or hn_give_up. Begin by observing the terminal. Never report victory yourself; the runner checks it. Initial screen: ${initialJson}`;

      const accepted = rec(
        await activeRpc.request("prompt", { message: prompt }, 30000, signal),
      );
      if (accepted?.disposition === "handled")
        throw new Error("Initial game prompt was unexpectedly intercepted.");
      this.attemptStarted = true;
      this.setPhase("RUNNING", "thinking");
      safeLog("Tool-loadout verified. Starting original Hacknet campaign.");

      if (!this.stopping) {
        this.trackTimer(
          setInterval(() => this.emitMetrics(), this.deps.metricsIntervalMs),
        );
        this.trackTimer(
          setInterval(() => {
            if (!this.stopping) void runJudge();
          }, this.deps.judgeIntervalMs),
        );
        this.trackTimer(
          setInterval(() => {
            if (statsInFlight || this.stopping) return;
            statsInFlight = true;
            void activeRpc
              .request("get_session_stats", {}, 4000)
              .then((res) => {
                const total = rec(rec(res)?.tokens)?.total;
                if (
                  this.stats &&
                  typeof total === "number" &&
                  Number.isFinite(total)
                )
                  this.stats.tokens = total;
              })
              .catch(() => {
                // Telemetry is non-fatal: locally accumulated tokens remain available.
              })
              .finally(() => {
                statsInFlight = false;
              });
          }, this.deps.statsIntervalMs),
        );
      }

      await finishedGate.promise;
    } catch (e) {
      if (!this.stopping) {
        const message = redact(
          e instanceof Error ? e.message : String(e),
          secretList(),
        );
        if (signal.aborted) this.finish("cancelled");
        else
          this.finish(
            this.attemptStarted ? "infra_error" : "preflight_failed",
            message,
          );
        safeLog(this.error ?? message);
      }
    } finally {
      this.clearTimers();
      if (this.thinkingSince !== undefined) {
        if (!this.thinkingTurnInCompaction)
          this.llmMs += Math.max(
            0,
            Math.min(performance.now(), this.stoppedAt ?? Infinity) -
              this.thinkingSince,
          );
        this.thinkingSince = undefined;
      }
      this.throughput.discard();
      this.recovery?.close();
      this.setPhase("CLEANUP", "cleaning up");
      if (rpc) {
        await Promise.race([
          rpc.request("abort", {}, 500).catch(() => undefined),
          delay(300, undefined, { ref: false }),
        ]).catch(() => undefined);
      }
      await Promise.allSettled([
        rpc ? rpc.stop() : Promise.resolve(),
        game ? game.close() : Promise.resolve(),
      ]);
      if (journal) await journal.close().catch(() => undefined);
      if (mutex) {
        try {
          await mutex.release();
        } catch {
          // Releasing an OS lock is best effort after process death.
        }
      }
    }

    const status: RunStatus =
      this.stopping ?? (this.attemptStarted ? "infra_error" : "preflight_failed");
    const finalMilestones: MilestoneState =
      status === "success"
        ? { ...this.milestones, victory: true }
        : { ...this.milestones, victory: this.lastJudge?.victory === true };
    const score =
      !this.attemptStarted || status === "preflight_failed"
        ? 0
        : computeMilestoneScore(finalMilestones);
    const includeError =
      status === "infra_error" || status === "preflight_failed";
    const gameTimeMs =
      this.gameTimeMs ??
      (this.lastJudge && typeof this.lastJudge.gameTimeMs === "number"
        ? this.lastJudge.gameTimeMs
        : undefined);
    const result: RunResult = {
      runId,
      status,
      score,
      milestones: finalMilestones,
      ...(status === "game_over"
        ? { gameOverReason: this.gameOverReason ?? "unknown" }
        : {}),
      model: config.model,
      api: config.api,
      endpoint: new URL(config.baseUrl).href,
      startedAt,
      wallMs:
        this.stats && this.attemptStarted
          ? Math.max(0, (this.stoppedAt ?? performance.now()) - this.stats.started)
          : 0,
      ...(this.harnessStartupMs !== undefined
        ? { harnessStartupMs: this.harnessStartupMs }
        : {}),
      ...(gameTimeMs !== undefined ? { gameTimeMs } : {}),
      ...(status === "success" && this.victoryGameTimeMs !== undefined
        ? { victoryGameTimeMs: this.victoryGameTimeMs }
        : {}),
      steps: this.stats?.steps ?? 0,
      errors: this.stats?.errors ?? 0,
      tokens: this.stats?.tokens ?? this.localTokens,
      llmMs: this.llmMs,
      toolMs: this.toolMs,
      ...this.throughput.snapshot(),
      ...(this.recovery?.snapshot() ?? { providerPauses: 0, providerPauseMs: 0 }),
      knowledge: config.knowledge,
      observation: config.observation,
      skipIntro: config.skipIntro,
      ...(includeError && this.error
        ? { error: redact(this.error, secretList()) }
        : {}),
      ...(this.lastJudge ? { evidence: this.lastJudge } : {}),
      goal: BENCHMARK_GOAL,
      demo: false,
      thinking: effectiveThinking,
      contextWindow: config.contextWindow,
      maxOutputTokens: config.maxOutputTokens,
      gameWindow: gameWindow(config),
      ...(provenance ? { provenance } : {}),
      ...(this.sawUsageTokens ? { usageTokens: { ...this.localUsage } } : {}),
      ...(options?.matrix ? { matrix: { ...options.matrix } } : {}),
    };

    if (folderCreated || this.attemptStarted) {
      try {
        await mkdir(folder, { recursive: true });
        await writeJson(path.join(folder, "result.json"), result);
      } catch (e) {
        safeLog(`Could not write result.json: ${(e as Error).message}`);
      }
    }
    if (!result.demo && this.attemptStarted) {
      try {
        await mkdir(path.dirname(resultsFile), { recursive: true });
        await appendFile(resultsFile, JSON.stringify(result) + "\n", {
          mode: 0o600,
        });
      } catch (e) {
        safeLog(`Could not append results.jsonl: ${(e as Error).message}`);
      }
    }
    this.phase = "FINISHED";
    this.emit("phase", "FINISHED");
    this.emitMetrics();
    this.emit("result", result);
    return result;
  }

  private async demo(config: BenchConfig): Promise<RunResult> {
    this.setPhase("DEMO", "simulating");
    this.log("SIMULATION ONLY — no game, API, credentials, or benchmark score.");
    const started = performance.now();
    let steps = 0;
    try {
      for (const [action, output] of [
        [
          "hn_screen {}",
          "Hacknet OS\nConnection established.\nType help to begin.",
        ],
        [
          'hn_cmd {"cmd":"help"}',
          "connect · scan · probe · ls · cd · cat · scp · porthack",
        ],
        [
          'hn_cmd {"cmd":"connect 192.0.2.17"}',
          "Connected to test node (fictional demo address).",
        ],
        ['hn_cmd {"cmd":"probe"}', "22 SSH — OPEN\nRequired open ports: 1"],
        ['hn_cmd {"cmd":"SSHcrack 22"}', "SSHcrack running…"],
        ['hn_wait {"seconds":2}', "SSH port cracked."],
        ['hn_cmd {"cmd":"porthack"}', "Administrator access granted."],
        ['hn_mail {"action":"list"}', "[0] Welcome\n[1] First assignment"],
      ]) {
        await delay(650, undefined, { signal: this.cancellation.signal });
        this.emit("action", action);
        this.emit("observation", output);
        steps++;
        this.emit("metrics", {
          wallMs: performance.now() - started,
          steps,
          tokens: steps * 310,
          llmMs: steps * 100,
          toolMs: steps * 150,
          outputTokens: steps * 5,
          generationMs: steps * 100,
          outputTps: 50,
          tpsSamples: steps,
        });
        this.emit("state", this.snapshot);
      }
    } catch {
      // User may cancel a demo safely.
    }
    const demoStatus: RunStatus = this.stopping ?? "success";
    this.finish(demoStatus);
    const result: RunResult = {
      runId: "demo",
      status: demoStatus,
      score: 0,
      milestones: { tutorialDone: false, missionsFinished: 0, victory: false },
      model: "DEMO / synthetic agent",
      api: "none",
      endpoint: "none",
      startedAt: new Date().toISOString(),
      wallMs: (this.stoppedAt ?? performance.now()) - started,
      steps,
      errors: 0,
      tokens: 0,
      llmMs: 0,
      toolMs: 0,
      knowledge: config.knowledge,
      observation: "text",
      skipIntro: config.skipIntro,
      goal: "ui-preview-only",
      demo: true,
      thinking: "off",
    };
    this.phase = "FINISHED";
    this.emit("phase", "FINISHED");
    this.emit("result", result);
    return result;
  }
}
