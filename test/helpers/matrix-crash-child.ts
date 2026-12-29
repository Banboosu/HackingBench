import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { writeJson, type BenchConfig } from "../../src/config.js";
import type { RunResult } from "../../src/core/benchmark.js";
import { buildMatrixPlan, type MatrixPlan } from "../../src/core/matrix.js";
import { runMatrix, type RunnerLike } from "../../src/core/matrix-runner.js";
import {
  buildSyntheticResult,
  deterministicOutcome,
} from "./matrix-outcomes.js";

interface ChildSpec {
  runtimeDir: string;
  matrix: unknown;
  baseConfig: BenchConfig;
  mode: "normal" | "sigkill-after-result" | "sigkill-mid-run" | "sigint-mid-run";
  crashExecutionNumber: number;
  execLogFile: string;
  readyFile?: string;
  triggerFile?: string;
}

class SimulatedRunner extends EventEmitter implements RunnerLike {
  paused = false;
  private stopping = false;
  private wake?: () => void;

  constructor(
    private readonly ctx: {
      runtimeDir: string;
      resultsFile: string;
      spec: ChildSpec;
      plan: MatrixPlan;
      execCounter: { n: number };
    },
  ) {
    super();
  }

  stop(): void {
    this.stopping = true;
    this.wake?.();
  }

  failInfrastructure(reason: string): void {
    this.stopping = true;
    this.wake?.();
    void reason;
  }

  async resume(): Promise<void> {
    this.paused = false;
    this.emit("resumed");
  }

  async run(
    config: BenchConfig,
    _key: string,
    _demo: boolean,
    options?: { runId?: string; matrix?: NonNullable<RunResult["matrix"]> },
  ): Promise<RunResult> {
    const tag = options!.matrix!;
    const runId = options!.runId!;
    const myNumber = ++this.ctx.execCounter.n;
    const { spec, resultsFile } = this.ctx;
    appendFileSync(
      spec.execLogFile,
      JSON.stringify({
        slot: tag.slot,
        repeat: tag.repeat,
        infraTry: tag.infraTry,
        runId,
        execNumber: myNumber,
      }) + "\n",
    );

    const runFolder = path.join(spec.runtimeDir, "runs", runId);
    const isTarget = myNumber === spec.crashExecutionNumber;

    if (isTarget && spec.mode === "sigint-mid-run") {
      if (spec.readyFile) writeFileSync(spec.readyFile, "ready");
      let poll: NodeJS.Timeout | undefined;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        if (spec.triggerFile)
          poll = setInterval(() => {
            if (existsSync(spec.triggerFile!)) resolve();
          }, 10);
      });
      if (poll) clearInterval(poll);
      const result = buildSyntheticResult(
        config,
        tag,
        runId,
        "cancelled",
        { error: undefined, score: 0 },
      );
      mkdirSync(runFolder, { recursive: true });
      await writeJson(path.join(runFolder, "result.json"), result);
      appendFileSync(resultsFile, JSON.stringify(result) + "\n");
      return result;
    }

    // Simulate a short interval of live model work (giving SIGINT a window to land).
    await new Promise((resolve) => setTimeout(resolve, 25));

    const status = this.stopping
      ? "cancelled"
      : deterministicOutcome(tag.slot, tag.repeat, tag.infraTry);
    const result = buildSyntheticResult(
      config,
      tag,
      runId,
      status === "cancelled" ? "cancelled" : status,
      status === "cancelled" ? { score: 0 } : {},
    );

    if (isTarget && spec.mode === "sigkill-after-result") {
      // Real RunController writes result.json via writeJson BEFORE appending results.jsonl.
      mkdirSync(runFolder, { recursive: true });
      await writeJson(path.join(runFolder, "result.json"), result);
      process.kill(process.pid, "SIGKILL");
    }
    if (isTarget && spec.mode === "sigkill-mid-run") {
      mkdirSync(runFolder, { recursive: true });
      writeFileSync(path.join(runFolder, "partial-events.jsonl"), '{"half":');
      // Simulate a torn write of results.jsonl without trailing newline.
      appendFileSync(resultsFile, JSON.stringify(result).slice(0, 45));
      process.kill(process.pid, "SIGKILL");
    }

    mkdirSync(runFolder, { recursive: true });
    await writeJson(path.join(runFolder, "result.json"), result);
    appendFileSync(resultsFile, JSON.stringify(result) + "\n");
    return result;
  }
}

async function main() {
  const spec = JSON.parse(
    await readFile(process.argv[2]!, "utf8"),
  ) as ChildSpec;
  const plan = buildMatrixPlan(spec.matrix, spec.baseConfig);
  const execCounter = { n: 0 };
  const ac = new AbortController();
  process.on("SIGINT", () => ac.abort());
  process.on("SIGTERM", () => ac.abort());

  const out = await runMatrix(
    plan,
    {
      signal: ac.signal,
      onLog: (m) => process.stderr.write(`[child] ${m}\n`),
    },
    {
      runtimeDir: spec.runtimeDir,
      keyForConfig: async () => "child-fake-key",
      createRunner: (ctx) =>
        new SimulatedRunner({
          runtimeDir: ctx.runtimeDir,
          resultsFile: ctx.resultsFile,
          spec,
          plan,
          execCounter,
        }),
      sleep: async () => undefined,
    },
  );
  process.stdout.write(
    JSON.stringify({
      state: out.state,
      completed: out.summary.completedLogical,
      corruptJsonlLines: out.corruptJsonlLines,
    }) + "\n",
  );
  if (out.state === "interrupted") process.exitCode = 130;
}

main().catch((e) => {
  process.stderr.write(`child fatal: ${(e as Error).stack ?? e}\n`);
  process.exitCode = 1;
});
