import {
  appendFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { RUNTIME, writeJson, type BenchConfig } from "../config.js";
import { AUTH_FILE, endpointIdentity, projectKey } from "../pi/project.js";
import { RunController } from "../runner.js";
import {
  BENCHMARK_GOAL,
  type MatrixRunTag,
  type RunResult,
  type RunStatus,
} from "./benchmark.js";
import { assertNoLinks, redact } from "./safety.js";
import {
  MATRIX_RUN_ID_RE,
  computeMatrixSummary,
  evaluateLogicalSlot,
  matrixRunId,
  renderMatrixMarkdown,
  type LogicalSlotProgress,
  type MatrixPlan,
  type MatrixSummary,
} from "./matrix.js";

export interface RunnerLike {
  run(
    config: BenchConfig,
    key: string,
    demo: boolean,
    options?: { runId?: string; matrix?: MatrixRunTag },
  ): Promise<RunResult>;
  resume(): Promise<void>;
  stop(): void;
  failInfrastructure?(reason: string): void;
  readonly paused?: boolean;
  on(event: string, listener: (...args: any[]) => void): unknown;
  off(event: string, listener: (...args: any[]) => void): unknown;
}

export interface MatrixProgressEvent {
  planId: string;
  slotId: string;
  repeat: number;
  infraTry: number;
  result: RunResult;
  completedLogical: number;
  totalLogical: number;
}

export interface MatrixRunnerDependencies {
  runtimeDir?: string;
  authFile?: string;
  keyForConfig?: (config: BenchConfig) => Promise<string>;
  createRunner?: (ctx: {
    runtimeDir: string;
    resultsFile: string;
  }) => RunnerLike;
  isPidAlive?: (pid: number) => boolean;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface MatrixRunOutput {
  state: "completed" | "interrupted" | "partial";
  plan: MatrixPlan;
  summary: MatrixSummary;
  matrixDir: string;
  resultsFile: string;
  reportFile: string;
  summaryFile: string;
  corruptJsonlLines: number;
}

export interface MatrixPreflightInfo {
  planId: string;
  totalLogical: number;
  completedLogical: number;
  logicalRemaining: number;
  matrixDir: string;
  lockedByPid: number | null;
  keyStatus: Array<{
    endpointIdentity: string;
    baseUrl: string;
    hasKey: boolean;
    error?: string;
  }>;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function readJsonSafe(file: string): Promise<RunResult | null> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as RunResult;
    return parsed && typeof parsed.runId === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return delay(ms, undefined, { signal }).catch(() => undefined);
}

const processActivePlans = new Set<string>();

interface PlanLock {
  release: () => Promise<void>;
}

/**
 * Cross-platform plan-level single-writer lock via atomic `wx` creation with PID
 * liveness check. Stale locks left by a SIGKILLed scheduler are reclaimed only
 * after verifying their PID is dead. Release never unlinks another owner's file.
 */
async function acquirePlanLock(
  matrixDir: string,
  planId: string,
  isPidAlive: (pid: number) => boolean,
): Promise<PlanLock> {
  if (processActivePlans.has(planId))
    throw new Error(
      `Matrix plan ${planId} is already running in this process. Two concurrent schedulers for one plan are not allowed.`,
    );
  await mkdir(matrixDir, { recursive: true });
  const lockFile = path.join(matrixDir, "scheduler.lock");

  for (let attempt = 0; attempt < 10; attempt++) {
    const token = randomUUID();
    try {
      const handle = await open(lockFile, "wx", 0o600);
      try {
        await handle.writeFile(
          JSON.stringify({
            pid: process.pid,
            token,
            createdAt: new Date().toISOString(),
          }) + "\n",
        );
      } finally {
        await handle.close();
      }
      processActivePlans.add(planId);
      return {
        async release() {
          processActivePlans.delete(planId);
          try {
            const raw = await readFile(lockFile, "utf8");
            const cur = JSON.parse(raw) as { token?: string };
            if (cur?.token === token)
              await unlink(lockFile).catch(() => undefined);
          } catch {
            // Lock already removed; nothing to delete.
          }
        },
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let st: Awaited<ReturnType<typeof stat>> | undefined;
      try {
        st = await stat(lockFile);
      } catch {
        continue; // Released between open and stat.
      }
      let pid: number | undefined;
      try {
        const parsed = JSON.parse(await readFile(lockFile, "utf8")) as {
          pid?: number;
        };
        if (Number.isInteger(parsed.pid) && (parsed.pid ?? 0) > 0) pid = parsed.pid;
      } catch {
        pid = undefined;
      }
      if (pid !== undefined) {
        if (isPidAlive(pid))
          throw new Error(
            `Matrix plan ${planId} is already running under PID ${pid} (lock ${lockFile}). Stop that scheduler before resuming.`,
          );
        // Provably dead PID (e.g. SIGKILLed scheduler): reclaim immediately.
        await unlink(lockFile).catch(() => undefined);
        continue;
      }
      // Unparseable lock may still be mid-write by another process: brief grace window.
      if (Date.now() - st.mtimeMs < 5000) {
        await delay(150);
        continue;
      }
      await unlink(lockFile).catch(() => undefined);
    }
  }
  throw new Error(
    `Could not acquire matrix scheduler lock for ${planId} at ${lockFile} after retries. Remove stale lock only if no scheduler is running.`,
  );
}

/**
 * Append-only matrix-local results.jsonl with incremental byte-offset tailing.
 * Last record per runId wins, so re-running an interrupted deterministic runId
 * cleanly supersedes its prior `cancelled` line without rewriting the file.
 */
class MatrixAttemptLog {
  private byteOffset = 0;
  private readonly byRunId = new Map<string, RunResult>();
  private readonly groups = new Map<string, RunResult[]>();
  private readonly completeByKey = new Map<string, boolean>();
  private completedCount = 0;
  corruptLines = 0;

  constructor(
    readonly file: string,
    private readonly planId: string,
    private readonly infraRetries = 1,
  ) {}

  async init(createDir = true): Promise<void> {
    if (createDir) await mkdir(path.dirname(this.file), { recursive: true });
    this.byteOffset = 0;
    this.byRunId.clear();
    this.groups.clear();
    this.completeByKey.clear();
    this.completedCount = 0;
    this.corruptLines = 0;
    await this.syncTail();
  }

  get completedLogical(): number {
    return this.completedCount;
  }

  async syncTail(): Promise<void> {
    if (!(await pathExists(this.file))) return;
    const handle = await open(this.file, "r");
    try {
      const st = await handle.stat();
      if (st.size <= this.byteOffset) return;
      const buf = Buffer.alloc(st.size - this.byteOffset);
      const { bytesRead } = await handle.read(buf, 0, buf.length, this.byteOffset);
      const slice = buf.subarray(0, bytesRead);
      const lastNl = slice.lastIndexOf(0x0a);
      if (lastNl < 0) return; // Partial trailing line from a crash: consume only complete lines.
      const complete = slice.subarray(0, lastNl + 1).toString("utf8");
      this.byteOffset += lastNl + 1;
      for (const raw of complete.split("\n")) {
        const line = raw.replace(/\r$/, "");
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as RunResult;
          if (rec && typeof rec.runId === "string") this.ingest(rec);
          else this.corruptLines++;
        } catch {
          this.corruptLines++;
        }
      }
    } finally {
      await handle.close();
    }
  }

  private ingest(rec: RunResult): void {
    if (rec.matrix?.planId !== this.planId || rec.demo) return;
    const prev = this.byRunId.get(rec.runId);
    const touchedKeys = new Set<string>();
    if (prev?.matrix) {
      const oldKey = `${prev.matrix.slot}\n${prev.matrix.repeat}`;
      const list = this.groups.get(oldKey);
      if (list) {
        const idx = list.findIndex((r) => r.runId === rec.runId);
        if (idx >= 0) list.splice(idx, 1);
      }
      touchedKeys.add(oldKey);
    }
    this.byRunId.set(rec.runId, rec);
    const newKey = `${rec.matrix.slot}\n${rec.matrix.repeat}`;
    const group = this.groups.get(newKey);
    if (group) group.push(rec);
    else this.groups.set(newKey, [rec]);
    touchedKeys.add(newKey);

    for (const key of touchedKeys) {
      const [slotId, repStr] = key.split("\n");
      const repeat = Number(repStr);
      const wasComplete = this.completeByKey.get(key) ?? false;
      const nowComplete = evaluateLogicalSlot(
        slotId!,
        repeat,
        this.groups.get(key) ?? [],
        this.infraRetries,
      ).complete;
      if (nowComplete !== wasComplete) {
        this.completeByKey.set(key, nowComplete);
        this.completedCount += nowComplete ? 1 : -1;
      }
    }
  }

  /** Ensure `rec` is the effective persisted line for its runId (append-only). */
  async persist(rec: RunResult): Promise<void> {
    await this.syncTail();
    const current = this.byRunId.get(rec.runId);
    const line = JSON.stringify(rec);
    if (current && JSON.stringify(current) === line) return;

    // Terminate any partial trailing line left by a SIGKILLed writer first.
    if (await pathExists(this.file)) {
      const st = await stat(this.file);
      if (st.size > 0) {
        const handle = await open(this.file, "r");
        try {
          const b = Buffer.alloc(1);
          await handle.read(b, 0, 1, st.size - 1);
          if (b[0] !== 0x0a) await appendFile(this.file, "\n");
        } finally {
          await handle.close();
        }
      }
    }
    await appendFile(this.file, line + "\n", { mode: 0o600 });
    await this.syncTail();
  }

  getByRunId(runId: string): RunResult | undefined {
    return this.byRunId.get(runId);
  }

  evaluate(
    cell: MatrixPlan["cells"][number],
    repeat: number,
    infraRetries: number,
  ): LogicalSlotProgress {
    const group = this.groups.get(`${cell.slotId}\n${repeat}`) ?? [];
    return evaluateLogicalSlot(cell.slotId, repeat, group, infraRetries, cell.slot);
  }

  allEffective(): RunResult[] {
    return Array.from(this.byRunId.values());
  }
}

async function moveAside(src: string, destDir: string): Promise<boolean> {
  if (!(await pathExists(src))) return false;
  await mkdir(destDir, { recursive: true });
  const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  await rename(src, path.join(destDir, `${path.basename(src)}-${stamp}`));
  return true;
}

async function writeAtomicText(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, "w", 0o600);
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
  await rename(temp, file);
}

function infraExceptionResult(
  cell: MatrixPlan["cells"][number],
  tag: MatrixRunTag,
  runId: string,
  error: unknown,
  secrets: string[],
): RunResult {
  const message = redact(
    error instanceof Error ? error.message : String(error),
    secrets,
  );
  return {
    runId,
    status: "infra_error",
    score: 0,
    milestones: { tutorialDone: false, missionsFinished: 0, victory: false },
    model: cell.config.model,
    api: cell.config.api,
    endpoint: new URL(cell.config.baseUrl).href,
    startedAt: new Date().toISOString(),
    wallMs: 0,
    steps: 0,
    errors: 0,
    tokens: 0,
    llmMs: 0,
    toolMs: 0,
    knowledge: cell.config.knowledge,
    observation: cell.config.observation,
    skipIntro: cell.config.skipIntro,
    error: message || "Runner threw an unexpected infrastructure error.",
    goal: BENCHMARK_GOAL,
    demo: false,
    thinking: cell.config.thinking,
    matrix: tag,
  };
}

async function resolveCellKeys(
  plan: MatrixPlan,
  keyForConfig: (config: BenchConfig) => Promise<string>,
): Promise<Map<string, string>> {
  const byEndpoint = new Map<string, string>();
  for (const cell of plan.cells) {
    const id = endpointIdentity(cell.config);
    if (!byEndpoint.has(id)) {
      const key = await keyForConfig(cell.config);
      if (!key)
        throw new Error(
          `No API key found for endpoint ${cell.config.baseUrl} (${id}). Save one with /login ${id} before running the matrix.`,
        );
      byEndpoint.set(id, key);
    }
  }
  return byEndpoint;
}

/**
 * Read-only preflight for a matrix: validates keys per unique endpoint, checks
 * whether another live scheduler holds the plan lock, and counts remaining work.
 */
export async function checkMatrixPreflight(
  plan: MatrixPlan,
  deps: MatrixRunnerDependencies = {},
): Promise<MatrixPreflightInfo> {
  const runtimeDir = deps.runtimeDir ?? RUNTIME;
  const matrixDir = path.join(runtimeDir, "matrices", plan.planId);
  const keyForConfig =
    deps.keyForConfig ?? ((c: BenchConfig) => projectKey(c, deps.authFile ?? AUTH_FILE));
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;

  const keyStatus: MatrixPreflightInfo["keyStatus"] = [];
  const seen = new Set<string>();
  for (const cell of plan.cells) {
    const id = endpointIdentity(cell.config);
    if (seen.has(id)) continue;
    seen.add(id);
    try {
      const key = await keyForConfig(cell.config);
      keyStatus.push({
        endpointIdentity: id,
        baseUrl: cell.config.baseUrl,
        hasKey: Boolean(key),
        ...(!key ? { error: "No key stored for this endpoint." } : {}),
      });
    } catch (e) {
      keyStatus.push({
        endpointIdentity: id,
        baseUrl: cell.config.baseUrl,
        hasKey: false,
        error: (e as Error).message,
      });
    }
  }

  let lockedByPid: number | null = null;
  const lockFile = path.join(matrixDir, "scheduler.lock");
  if (await pathExists(lockFile)) {
    try {
      const parsed = JSON.parse(await readFile(lockFile, "utf8")) as { pid?: number };
      if (Number.isInteger(parsed.pid) && parsed.pid && isPidAlive(parsed.pid))
        lockedByPid = parsed.pid;
    } catch {
      lockedByPid = null;
    }
  }

  const log = new MatrixAttemptLog(
    path.join(matrixDir, "results.jsonl"),
    plan.planId,
  );
  await log.init(false);
  const progressSummary = computeMatrixSummary(
    plan,
    log.allEffective(),
  ).summary;
  return {
    planId: plan.planId,
    totalLogical: progressSummary.totalLogical,
    completedLogical: progressSummary.completedLogical,
    logicalRemaining:
      progressSummary.totalLogical - progressSummary.completedLogical,
    matrixDir,
    lockedByPid,
    keyStatus,
  };
}

/**
 * Execute (or resume) a matrix plan sequentially. Never calls process.exit().
 * Passing an aborted `signal` (or aborting mid-run) stops cleanly, classifies the
 * in-flight run as `cancelled` via `runner.stop()`, persists report artifacts and
 * returns `state: "interrupted"` so a later invocation only runs missing slots.
 */
export async function runMatrix(
  plan: MatrixPlan,
  options: {
    signal?: AbortSignal;
    onProgress?: (event: MatrixProgressEvent) => void;
    onLog?: (message: string) => void;
  } = {},
  deps: MatrixRunnerDependencies = {},
): Promise<MatrixRunOutput> {
  const signal = options.signal;
  const runtimeDir = deps.runtimeDir ?? RUNTIME;
  const matrixDir = path.join(runtimeDir, "matrices", plan.planId);
  const runsDir = path.join(runtimeDir, "runs");
  const voidedDir = path.join(matrixDir, "voided-runs");
  const resultsFile = path.join(matrixDir, "results.jsonl");
  const reportFile = path.join(matrixDir, "report.md");
  const summaryFile = path.join(matrixDir, "summary.json");
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const sleep = deps.sleep ?? defaultSleep;
  const log = (...msg: string[]) => options.onLog?.(msg.join(" "));

  await mkdir(runtimeDir, { recursive: true });
  await assertNoLinks(runtimeDir, runtimeDir);
  await mkdir(matrixDir, { recursive: true });
  await assertNoLinks(runtimeDir, matrixDir);
  await mkdir(runsDir, { recursive: true });
  await assertNoLinks(runtimeDir, runsDir);

  // Pre-resolve every endpoint's key before spending any tokens or game time.
  const keyForConfig =
    deps.keyForConfig ?? ((c: BenchConfig) => projectKey(c, deps.authFile ?? AUTH_FILE));
  const keyByEndpoint = await resolveCellKeys(plan, keyForConfig);
  const knownSecrets = Array.from(keyByEndpoint.values());

  const lock = await acquirePlanLock(matrixDir, plan.planId, isPidAlive);
  const store = new MatrixAttemptLog(resultsFile, plan.planId, plan.spec.infraRetries);
  let state: MatrixRunOutput["state"] = "partial";
  let corruptJsonlLines = 0;
  let activeRunner: RunnerLike | undefined;
  let summary: MatrixSummary | undefined;

  const writeReports = async (
    batchState: MatrixSummary["state"],
  ): Promise<MatrixSummary> => {
    const { summary: s, progress } = computeMatrixSummary(
      plan,
      store.allEffective(),
      { state: batchState },
    );
    await writeJson(summaryFile, s);
    await writeAtomicText(reportFile, renderMatrixMarkdown(plan, s, progress));
    return s;
  };

  const countCompleted = (): number => store.completedLogical;

  const onExternalAbort = () => {
    try {
      activeRunner?.stop();
    } catch {
      // Best effort stop on abort.
    }
  };

  try {
    await store.init();
    corruptJsonlLines = store.corruptLines;

    // 1. Reconcile deterministic runIds under runs/ with matrix-local results.jsonl.
    const candidateRunIds = new Set<string>();
    for (const cell of plan.cells) {
      for (let r = 1; r <= cell.repeat; r++) {
        for (let t = 0; t <= plan.spec.infraRetries; t++)
          candidateRunIds.add(matrixRunId(plan.planId, cell.slotId, r, t));
      }
    }
    for (const rec of store.allEffective()) candidateRunIds.add(rec.runId);

    for (const name of await readdir(runsDir)) {
      if (!MATRIX_RUN_ID_RE.test(name)) continue;
      const dir = path.join(runsDir, name);
      const saved = await readJsonSafe(path.join(dir, "result.json"));
      const belongs =
        saved?.matrix?.planId === plan.planId ||
        (!saved && candidateRunIds.has(name));
      if (!belongs) continue;

      if (saved && saved.runId === name && saved.matrix?.planId === plan.planId) {
        const existing = store.getByRunId(name);
        if (
          !existing ||
          (existing.status === "cancelled" && saved.status !== "cancelled")
        ) {
          await store.persist(saved);
          log(`Recovered persisted result for interrupted journal write: ${name} (${saved.status})`);
        }
      } else {
        // Crashed mid-attempt before result.json was written: move partial artifacts aside.
        if (await moveAside(dir, voidedDir))
          log(`Quarantined incomplete run folder from a previous crash: ${name}`);
      }
    }

    signal?.addEventListener("abort", onExternalAbort, { once: true });
    await writeReports(signal?.aborted ? "interrupted" : "partial");

    const maxRepeat = plan.cells.reduce((m, c) => Math.max(m, c.repeat), 0);
    let lastReportMs = performance.now();
    let circuitBroken = false;
    let consecutivePreflightFailures = 0;
    let firstPreflightError = "";

    // Multi-pass round-robin: each pass gives every incomplete logical slot one
    // attempt in interleaved order, then repeats while work was advanced. Since
    // every executed attempt adds a non-cancelled record (bounded by 1+infraRetries
    // per slot), the loop is mathematically guaranteed to terminate.
    let madeProgress = true;
    passLoop: while (
      madeProgress &&
      !signal?.aborted &&
      !circuitBroken
    ) {
      madeProgress = false;
      for (let repeat = 1; repeat <= maxRepeat; repeat++) {
        for (const cell of plan.cells) {
          if (repeat > cell.repeat) continue;
          if (signal?.aborted) {
            state = "interrupted";
            break passLoop;
          }
          const slotProgress = store.evaluate(cell, repeat, plan.spec.infraRetries);
          if (slotProgress.complete) continue;
          madeProgress = true;

        const infraTry = slotProgress.nextInfraTry;
        const runId = matrixRunId(plan.planId, cell.slotId, repeat, infraTry);
        const tag: MatrixRunTag = {
          planId: plan.planId,
          slot: cell.slotId,
          repeat,
          infraTry,
        };
        const runFolder = path.join(runsDir, runId);

        // Re-running an operator-interrupted runId must start with fresh logs.
        await moveAside(runFolder, voidedDir);

        const runner =
          deps.createRunner?.({ runtimeDir, resultsFile }) ??
          new RunController({ runtimeDir, resultsFile });
        activeRunner = runner;

        // Serialized, single-flight provider pause recovery policy.
        let isPaused = false;
        let pauseLoopRunning = false;
        let autoResumes = 0;
        let lastPauseReason = "";
        let attemptSettled = false;
        const pausePolicy = plan.spec.pausePolicy;

        const failInfra = (reason: string) => {
          if (typeof runner.failInfrastructure === "function")
            runner.failInfrastructure(reason);
          else runner.stop();
        };

        const runPauseLoop = async (): Promise<void> => {
          if (pauseLoopRunning) return;
          pauseLoopRunning = true;
          try {
            while (isPaused && !attemptSettled && !signal?.aborted) {
              if (autoResumes >= pausePolicy.maxAutoResumes) {
                failInfra(
                  `Provider auto-resume budget exhausted (${autoResumes} auto-resume attempts). Last reason: ${lastPauseReason}`,
                );
                return;
              }
              const backoff =
                pausePolicy.backoffMs[
                  Math.min(autoResumes, pausePolicy.backoffMs.length - 1)
                ] ?? 0;
              await sleep(backoff, signal);
              if (!isPaused || attemptSettled || signal?.aborted) return;
              autoResumes++;
              try {
                await runner.resume();
              } catch (e) {
                lastPauseReason = redact(
                  e instanceof Error ? e.message : String(e),
                  knownSecrets,
                );
              }
              if (runner.paused === false) isPaused = false;
            }
            if (isPaused && !attemptSettled && !signal?.aborted)
              failInfra(
                `Provider auto-resume budget exhausted. Last reason: ${lastPauseReason}`,
              );
          } finally {
            pauseLoopRunning = false;
          }
        };

        const onPaused = (reason: unknown, kind?: unknown) => {
          if (attemptSettled) return;
          isPaused = true;
          lastPauseReason = String(reason ?? "provider paused");
          if (signal?.aborted) {
            try { runner.stop(); } catch {}
            return;
          }
          // 401/403 or 400 auth/request failures never recover by blind retries.
          if (kind === "auth" || kind === "request") {
            failInfra(
              `Non-retryable provider ${String(kind)} error during unattended batch: ${lastPauseReason}`,
            );
            return;
          }
          void runPauseLoop();
        };
        const onResumed = () => {
          isPaused = false;
        };
        const onSignalAbort = () => {
          try { runner.stop(); } catch {}
        };

        runner.on("paused", onPaused);
        runner.on("resumed", onResumed);
        signal?.addEventListener("abort", onSignalAbort);

        let watchdog: NodeJS.Timeout | undefined;
        if (plan.spec.maxAttemptWallMs > 0) {
          watchdog = setTimeout(() => {
            failInfra(
              `Matrix watchdog maxAttemptWallMs (${plan.spec.maxAttemptWallMs} ms) exceeded.`,
            );
          }, plan.spec.maxAttemptWallMs);
          watchdog.unref?.();
        }

        const key = keyByEndpoint.get(endpointIdentity(cell.config))!;
        let normalized: RunResult | undefined;
        try {
          const result = await runner.run(cell.config, key, false, {
            runId,
            matrix: tag,
          });
          normalized = { ...result, runId, matrix: tag };
        } catch (e) {
          if (signal?.aborted) {
            state = "interrupted";
          } else {
            normalized = infraExceptionResult(
              cell,
              tag,
              runId,
              e,
              knownSecrets,
            );
            log(
              `Attempt ${slotProgress.slotId}#${repeat} threw unexpectedly; recorded as infra_error: ${normalized.error}`,
            );
          }
        } finally {
          attemptSettled = true;
          if (watchdog) clearTimeout(watchdog);
          signal?.removeEventListener("abort", onSignalAbort);
          runner.off("paused", onPaused);
          runner.off("resumed", onResumed);
          if (activeRunner === runner) activeRunner = undefined;
        }

        if (normalized) {
          if (normalized.status === "cancelled" && !signal?.aborted) {
            normalized = {
              ...normalized,
              status: "infra_error",
              error:
                "Unexpected cancellation without operator interrupt; classified as infra_error for retry budget.",
            };
          }
          // Persist result.json unconditionally (atomic overwrite is a no-op when
          // RunController already wrote it) and ensure matrix results.jsonl has it.
          await mkdir(runFolder, { recursive: true });
          await writeJson(path.join(runFolder, "result.json"), normalized);
          await store.persist(normalized);

          if (normalized.status === "preflight_failed") {
            consecutivePreflightFailures++;
            if (!firstPreflightError)
              firstPreflightError = normalized.error ?? "preflight_failed";
          } else {
            consecutivePreflightFailures = 0;
          }
          if (consecutivePreflightFailures >= 3) {
            circuitBroken = true;
            state = "partial";
            log(
              `Circuit breaker: ${consecutivePreflightFailures} consecutive preflight_failed attempts with no model run between them. Fix environment/setup first and re-run to resume. First error: ${redact(firstPreflightError, knownSecrets)}`,
            );
          }

          const completedLogical = countCompleted();
          options.onProgress?.({
            planId: plan.planId,
            slotId: cell.slotId,
            repeat,
            infraTry,
            result: normalized,
            completedLogical,
            totalLogical: plan.totalRepeats,
          });
        }

          if (circuitBroken) break passLoop;

          const now = performance.now();
          if (now - lastReportMs >= 1500) {
            lastReportMs = now;
            await writeReports(signal?.aborted ? "interrupted" : "partial");
          }
          if (state === "interrupted" || signal?.aborted) {
            state = "interrupted";
            break passLoop;
          }
        }
      }
    }

    state =
      state === "interrupted" || signal?.aborted
        ? "interrupted"
        : circuitBroken
          ? "partial"
          : countCompleted() >= plan.totalRepeats
            ? "completed"
            : "partial";
  } finally {
    signal?.removeEventListener("abort", onExternalAbort);
    try {
      summary = await writeReports(state);
    } finally {
      // Never let report serialization failures leak process or file locks.
      corruptJsonlLines = store.corruptLines;
      await lock.release();
    }
  }

  return {
    state,
    plan,
    summary,
    matrixDir,
    resultsFile,
    reportFile,
    summaryFile,
    corruptJsonlLines,
  };
}
