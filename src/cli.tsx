#!/usr/bin/env bun
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig, type BenchConfig } from "./config.js";
import { createInterface } from "node:readline";
import { inspect, providerCatalog } from "./environment.js";
import { prepareGame } from "./game/setup.js";
import { RunController } from "./runner.js";
import { report } from "./report.js";
import { redact, terminalText } from "./core/safety.js";
import {
  controllerEnvironment,
  projectKey,
  prepareControllerDirectory,
} from "./pi/project.js";
import { buildMatrixPlan } from "./core/matrix.js";
import { checkMatrixPreflight, runMatrix } from "./core/matrix-runner.js";
import { buildRunTimeline, formatRunTimeline } from "./core/timeline.js";

const args = process.argv.slice(2);
const usage = `HackingBench — native pi Hacknet workbench

  bun run start             Native pi TUI: /provider /login /model /start /retry /stop
  bun run demo              Safe native-TUI preview (no API/game)
  bun run doctor            Detect Windows Bun, pi, Steam game and DLC
  bun run setup             Prepare isolated game copy (never launches)
  bun run start run         Headless live run, using project native /login auth
  bun run start report      Summarize real run artifacts
  bun run start timeline <runDir> [--max-rows N] [--json] [--out file]
                            Offline action timeline from events.jsonl (read-only)
  bun run bench <matrix.json> [--dry-run]
                            Run or resume an unattended batch matrix plan
  bun run start models      Read pi-provider model metadata (no credentials)
  bun run start --demo --headless  Scriptable simulation

Live mode requires Windows-native Bun >=1.4.4 and pi 1.12.0.
Native /login stores credentials in runtime/controller/auth.json, not global pi.
Use /provider to configure an endpoint, /model to choose, /test to verify.
Only /start launches a game attempt. Tool restrictions are not an OS sandbox.
`;
let key = "";
async function main(): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    return;
  }
  // Offline post-mortem diagnostics work even without a valid bench.json.
  if (args[0] === "timeline") {
    await runTimelineCommand(args.slice(1));
    return;
  }
  const config = await loadConfig();
  const print = (s: string) => console.log(terminalText(redact(s, [key])));
  const headless = args.includes("--headless") || args[0] === "run";
  const demo = args.includes("--demo");
  if (args[0] === "doctor") {
    const env = await inspect(config);
    console.log(JSON.stringify(env, null, 2));
    if (env.problems.length) process.exitCode = 1;
    return;
  }
  if (args[0] === "setup") {
    await prepareGame(config, print);
    return;
  }
  if (args[0] === "report") {
    print(await report());
    return;
  }
  if (args[0] === "models") {
    console.log(JSON.stringify(await providerCatalog(), null, 2));
    return;
  }
  if (args[0] === "bench") {
    await runBenchCommand(args.slice(1), config, print);
    return;
  }
  if (headless) {
    if (!demo) key = await projectKey(config);
    const run = new RunController();
    const stop = () => run.stop();
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    run.on("phase", (s) => print(`[${s}]`));
    run.on("log", print);
    run.on("action", print);
    run.on("observation", print);
    const input = demo
      ? undefined
      : createInterface({ input: process.stdin, terminal: false });
    input?.on("line", (line) => {
      const text = line.trim();
      if (text === "/retry") void run.resume().catch((e) => print(e.message));
      else if (text === "/stop") stop();
      else if (text)
        print("Headless control input supports only /retry and /stop.");
    });
    try {
      const result = await run.run(config, key, demo);
      print(JSON.stringify(result, null, 2));
      if (result.status !== "success") process.exitCode = 1;
    } finally {
      input?.close();
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
    return;
  }
  if (args.some((arg) => arg !== "--demo"))
    throw new Error("Unknown command. Use --help.");
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(usage);
    throw new Error(
      "Interactive mode needs a terminal. Use --demo --headless for a smoke test.",
    );
  }
  await prepareControllerDirectory();
  // Set before importing the SDK: pi also uses this path for native login notices,
  // crash/debug files and theme infrastructure. No ~/.pi/agent state is read/written.
  const env = controllerEnvironment();
  for (const name of Object.keys(process.env))
    if (!(name in env)) delete process.env[name];
  Object.assign(process.env, env);
  const { runNative } = await import("./ui/native.js");
  await runNative(config, demo);
}
main().catch((error) => {
  console.error(
    terminalText(redact(`HackingBench: ${(error as Error).message}`, [key])),
  );
  process.exitCode = 1;
});

async function runTimelineCommand(rest: string[]): Promise<void> {
  const positional: string[] = [];
  let maxRows = 400;
  let outFile: string | undefined;
  let isJson = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--max-rows" || a === "--out") {
      const v = rest[i + 1];
      if (v === undefined) throw new Error(`${a} requires a value.`);
      i++;
      if (a === "--max-rows") {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1) throw new Error("--max-rows must be a positive integer.");
        maxRows = n;
      } else {
        outFile = v;
      }
    } else if (a === "--json") {
      isJson = true;
    } else if (a.startsWith("--")) {
      throw new Error(`Unknown timeline option: ${a}`);
    } else {
      positional.push(a);
    }
  }
  const dirArg = positional[0];
  if (!dirArg || positional.length !== 1) {
    throw new Error("Usage: bun run start timeline <runDir> [--max-rows N] [--json] [--out file]");
  }
  const dir = path.resolve(dirArg);
  let rawEvents: string;
  try {
    rawEvents = await readFile(path.join(dir, "events.jsonl"), "utf8");
  } catch (e) {
    throw new Error(`Cannot read events.jsonl in ${dir}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let resultJson: unknown;
  try {
    resultJson = JSON.parse(await readFile(path.join(dir, "result.json"), "utf8"));
  } catch {
    resultJson = undefined;
  }
  const report = buildRunTimeline(rawEvents.split("\n"), { maxRows });
  const text = formatRunTimeline(report, resultJson);
  const payload = isJson ? JSON.stringify(report, null, 2) + "\n" : text + "\n";
  if (outFile) {
    const outAbs = path.resolve(outFile);
    await writeFile(outAbs, payload, "utf8");
    console.log(`Wrote ${outAbs} (tools=${report.stats.toolCalls}, rows=${report.allRows.length}).`);
  } else {
    process.stdout.write(isJson ? payload : text + "\n");
  }
}

async function runBenchCommand(
  rest: string[],
  baseConfig: BenchConfig,
  print: (s: string) => void,
): Promise<void> {
  const fileArg = rest.find((a) => !a.startsWith("--"));
  if (!fileArg)
    throw new Error(
      "Usage: bun run bench <matrix.json> [--dry-run]. See README section '批量矩阵评测'.",
    );
  const file = path.resolve(fileArg);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    throw new Error(
      `Could not read/parse matrix JSON at ${file}: ${(e as Error).message}`,
    );
  }
  const plan = buildMatrixPlan(raw, baseConfig);

  if (rest.includes("--dry-run")) {
    const info = await checkMatrixPreflight(plan);
    print(
      [
        `Dry run only — no model requests, game launches, or file writes were performed.`,
        `planId: ${info.planId}`,
        `Matrix directory: ${info.matrixDir}`,
        `Logical progress: ${info.completedLogical}/${info.totalLogical} done; remaining logical slots: ${info.logicalRemaining}`,
        info.lockedByPid !== null
          ? `LOCK WARNING: plan is currently running under PID ${info.lockedByPid}`
          : "Plan lock: free",
        "",
        "Cells:",
        ...plan.cells.map(
          (c) =>
            `  [${c.slotId}] repeat=${c.repeat} · ${c.config.model} · thinking=${c.config.thinking} · ${c.config.knowledge} · ${c.config.observation} · skipIntro=${c.config.skipIntro} · ${c.config.api} ${c.config.baseUrl}`,
        ),
        "",
        "Endpoint API keys:",
        ...info.keyStatus.map(
          (k) =>
            `  ${k.baseUrl} (${k.endpointIdentity}): ${k.hasKey ? "stored key found" : `MISSING — ${k.error ?? "run /login " + k.endpointIdentity}`}`,
        ),
      ].join("\n"),
    );
    if (
      info.lockedByPid !== null ||
      info.keyStatus.some((k) => !k.hasKey)
    )
      process.exitCode = 1;
    return;
  }

  const abortController = new AbortController();
  let signalCount = 0;
  const onSignal = () => {
    signalCount++;
    if (signalCount >= 2) process.exit(130);
    print(
      "Interrupt received: stopping the in-flight attempt cleanly and saving matrix progress. Press Ctrl+C again to force-quit immediately.",
    );
    abortController.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    print(
      `Starting matrix ${plan.spec.name} (${plan.planId}) · ${plan.totalRepeats} logical repeats across ${plan.cells.length} cells · output ${path.join("runtime", "matrices", plan.planId)}`,
    );
    const out = await runMatrix(plan, {
      signal: abortController.signal,
      onProgress: (ev) => {
        print(
          `[${ev.completedLogical}/${ev.totalLogical}] ${ev.slotId} repeat=${ev.repeat} try=${ev.infraTry + 1} -> ${ev.result.status}${ev.result.gameOverReason ? ` (${ev.result.gameOverReason})` : ""} score=${ev.result.score} wall=${(ev.result.wallMs / 1000).toFixed(1)}s`,
        );
      },
      onLog: (m) => print(m),
    });
    print(
      `Matrix finished with state="${out.state}" · logical ${out.summary.completedLogical}/${out.summary.totalLogical} · pass@1 rate=${out.summary.overall.passAt1.rate !== null ? `${(out.summary.overall.passAt1.rate * 100).toFixed(1)}%` : "N/A"} · report: ${out.reportFile}`,
    );
    if (out.corruptJsonlLines > 0)
      print(`Note: skipped ${out.corruptJsonlLines} corrupt line(s) in matrix results.jsonl (partial lines from a hard kill are ignored safely).`);
    if (out.state === "interrupted") process.exitCode = 130;
    else if (out.state !== "completed") process.exitCode = 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
