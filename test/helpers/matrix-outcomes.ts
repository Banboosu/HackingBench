import type { RunResult, RunStatus } from "../../src/core/benchmark.js";
import { BENCHMARK_GOAL } from "../../src/core/benchmark.js";
import type { BenchConfig } from "../../src/config.js";
import type { MatrixRunTag } from "../../src/core/benchmark.js";

/**
 * Deterministic synthetic model/game outcomes shared by the crash child fixture
 * and the parent assertions:
 * - On repeat 2 of either slot, the FIRST try (infraTry 0) is an `infra_error`
 *   (so scheduler must retry it once and then NEVER retry its model outcome).
 * - Slot s0 model outcomes: odd repeat -> success, even repeat -> game_over.
 * - Slot s1 model outcomes: repeat % 3 === 0 -> gave_up, else success.
 */
export function deterministicOutcome(
  slotId: string,
  repeat: number,
  infraTry: number,
): RunStatus {
  if (infraTry === 0 && repeat === 2) return "infra_error";
  if (slotId === "s0") return repeat % 2 === 1 ? "success" : "game_over";
  return repeat % 3 === 0 ? "gave_up" : "success";
}

export function expectedFinalOutcome(
  slotId: string,
  repeat: number,
  infraRetries: number,
): { status: RunStatus; tries: number } {
  let tries = 0;
  for (let infraTry = 0; infraTry <= 10; infraTry++) {
    tries++;
    const status = deterministicOutcome(slotId, repeat, infraTry);
    if (status !== "infra_error" || tries >= 1 + infraRetries)
      return { status, tries };
  }
  throw new Error("unreachable");
}

export function buildSyntheticResult(
  config: BenchConfig,
  tag: MatrixRunTag,
  runId: string,
  status: RunStatus,
  overrides: Partial<RunResult> = {},
): RunResult {
  const score =
    status === "success" ? 1 : status === "game_over" ? 0.16 : 0.08;
  return {
    runId,
    status,
    score,
    milestones: {
      tutorialDone: true,
      missionsFinished: score === 1 ? 5 : 3,
      victory: status === "success",
    },
    ...(status === "game_over" ? { gameOverReason: "traced" as const } : {}),
    model: config.model,
    api: config.api,
    endpoint: new URL(config.baseUrl).href,
    startedAt: new Date().toISOString(),
    wallMs: 500 + repeatSalt(tag.repeat),
    steps: 4,
    errors: 0,
    tokens: 120,
    usageTokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
    llmMs: 300,
    toolMs: 50,
    knowledge: config.knowledge,
    observation: config.observation,
    skipIntro: config.skipIntro,
    goal: BENCHMARK_GOAL,
    demo: false,
    thinking: config.thinking,
    matrix: { ...tag },
    ...overrides,
  };
}

function repeatSalt(repeat: number): number {
  return (repeat % 5) * 25;
}
