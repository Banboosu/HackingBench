/**
 * Run HackingBench's real RunController on macOS against Mac Wine Hacknet with a real
 * model through pi 1.12.0 RPC. Default target: tokenswitch deepseek-v4.1-flash-1214.
 *
 * Usage (from project root, requires local runtime/mac-wine environment):
 *   bun tools/mac-wine/run_real_model.ts --minutes 15
 *   bun tools/mac-wine/run_real_model.ts --minutes 45 --skip-intro true
 */
import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { defaults, type BenchConfig } from "../../src/config.js";
import { RunController, type RunResult } from "../../src/runner.js";
import { createMacWineRunnerDeps, MAC_WINE } from "./mac_wine_adapter.js";

function argValue(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

// tokenswitch deepseek-v4.1-flash-1214 (friendly id in models.yaml is deepseek-v4.1-flash-1214;
// proxy binds quota by wire id mode-6eb01c1921684b2ab0f83539ab68ffd6).
const modelWireId = argValue("--model-id", "mode-6eb01c1921684b2ab0f83539ab68ffd6");
const baseUrl = argValue("--base-url", "http://127.0.0.1:15722/opencode/mode-6eb01c1921684b2ab0f83539ab68ffd6/v1");
const apiKey = argValue("--key", "PROXY_MANAGED");
const minutes = Number(argValue("--minutes", "15"));
const skipIntro = argValue("--skip-intro", "true") === "true";
const knowledge = argValue("--knowledge", "L1") === "L0" ? "L0" : "L1";
const tag = argValue("--tag", `ds41flash-${Date.now()}`);

const outDir = path.join(MAC_WINE, "bench-runs", `model-${tag}`);
await mkdir(outDir, { recursive: true });
const resultsFile = path.join(outDir, "results.jsonl");

const config: BenchConfig = {
  ...defaults(),
  api: "openai-completions",
  baseUrl,
  model: modelWireId,
  thinking: "off",
  contextWindow: 131072,
  maxOutputTokens: 8192,
  knowledge,
  observation: "text",
  skipIntro,
  gameWindowWidth: 1280,
  gameWindowHeight: 800,
  gameFullscreen: false,
  headers: { "User-Agent": "opencode/2.3.2" },
};

console.log(`[run_real_model] model=${modelWireId} (tokenswitch deepseek-v4.1-flash-1214) baseUrl=${baseUrl}`);
console.log(`[run_real_model] skipIntro=${skipIntro} knowledge=${knowledge} wallBudgetMin=${minutes} outDir=${outDir}`);

const controller = new RunController(createMacWineRunnerDeps({ gameTimeoutSec: minutes * 60 + 300, resultsFile }));
const startedAt = Date.now();

controller.on("log", (msg: string) => console.log(`[log ${((Date.now() - startedAt) / 1000).toFixed(0)}s]`, msg));
controller.on("phase", (phase: string) => console.log(`\n=== PHASE ${phase} at ${((Date.now() - startedAt) / 1000).toFixed(1)}s ===\n`));

const metricsTimer = setInterval(() => {
  const s = controller.snapshot;
  const line = {
    sec: Math.round((Date.now() - startedAt) / 1000),
    phase: s.phase,
    activity: s.activity,
    paused: s.paused,
    wallMs: Math.round(s.wallMs),
    gameTimeMs: s.gameTimeMs,
    steps: s.steps,
    errors: s.errors,
    tokens: s.tokens,
    milestones: s.milestones,
  };
  console.log("[metrics]", JSON.stringify(line));
}, 30000);

let stoppedBySignal = false;
const onSignal = () => {
  if (stoppedBySignal) return;
  stoppedBySignal = true;
  console.log("[signal] stopping RunController...");
  controller.stop();
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

const budgetTimer = setTimeout(() => {
  console.log(`[budget] ${minutes} min wall budget reached -> controller.stop()`);
  controller.stop();
}, minutes * 60 * 1000);

let result: RunResult | undefined;
let fatalError = "";
try {
  result = await controller.run(config, apiKey, false);
} catch (e) {
  fatalError = e instanceof Error ? e.message : String(e);
  console.error("[run_real_model] run() threw:", e);
} finally {
  clearInterval(metricsTimer);
  clearTimeout(budgetTimer);
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
}

await writeFile(path.join(outDir, "run-summary.json"), JSON.stringify({
  friendlyModel: "deepseek-v4.1-flash-1214",
  wireModel: modelWireId,
  provider: "tokenswitch",
  runtime: "macOS host RunController/pi -> Wine/FEX Hacknet (bridge v2)",
  config,
  result,
  fatalError,
  finishedAt: new Date().toISOString(),
}, null, 2) + "\n");

console.log("\n=== FINAL RESULT ===");
console.log(JSON.stringify({
  status: result?.status,
  score: result?.score,
  wallMs: result?.wallMs,
  gameTimeMs: result?.gameTimeMs,
  steps: result?.steps,
  errors: result?.errors,
  tokens: result?.tokens,
  milestones: result?.milestones,
  providerPauses: result?.providerPauses,
  error: result?.error || fatalError,
  outDir,
}, null, 2));
process.exit(fatalError ? 1 : 0);
