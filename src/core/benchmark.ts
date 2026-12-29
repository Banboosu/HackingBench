export type RunStatus =
  | "success"
  | "game_over"
  | "gave_up"
  | "cancelled"
  | "infra_error"
  | "preflight_failed";

export type GameOverReason =
  | "traced"
  | "crashed"
  | "reboot_lockout"
  | "unknown";

/** Privileged campaign progress observed by the bridge judge, never by player tools. */
export interface MilestoneState {
  tutorialDone: boolean;
  missionsFinished: number;
  victory: boolean;
}

export interface RunProvenance {
  pi: string;
  runtime: string;
  pathfinder: string;
  adapter: string;
  game: string;
  /** Hash of prompts, tool schemas/descriptions, command policy, player/terminal code and spec params. */
  harnessSpec: string;
  /** Hash of game mission/script content and full plugin binary allowlist. */
  content: string;
  git?: string;
}

/** Provenance tag linking an attempt to a matrix plan and logical repeat slot. */
export interface MatrixRunTag {
  /** Matrix plan id (`<name>-<hash12>`). */
  planId: string;
  /** Stable cell slot identifier within the matrix. */
  slot: string;
  /** 1-based logical repeat index within the slot. */
  repeat: number;
  /** 0-based non-interrupted execution index (0 = initial, 1.. = infra retries). */
  infraTry: number;
}

export interface TokenUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface RunResult {
  runId: string;
  status: RunStatus;
  /** 1 only for a verified victory; otherwise bounded milestone progress in [0, 0.7]. */
  score: number;
  milestones: MilestoneState;
  gameOverReason?: GameOverReason;
  model: string;
  api: string;
  endpoint: string;
  startedAt: string;
  /** Active attempt wall time (from agent start); excludes preflight/setup/boot. */
  wallMs: number;
  /** Preflight + setup + game boot + pi handshake time before the active attempt clock. */
  harnessStartupMs?: number;
  /** In-game elapsed time reported by the bridge (OS timer / currentElapsedTime). */
  gameTimeMs?: number;
  victoryGameTimeMs?: number;
  steps: number;
  errors: number;
  tokens: number;
  llmMs: number;
  toolMs: number;
  knowledge: string;
  observation: string;
  skipIntro?: boolean;
  providerPauses?: number;
  providerPauseMs?: number;
  error?: string;
  outputTokens?: number;
  generationMs?: number;
  outputTps?: number;
  tpsSamples?: number;
  goal: string;
  evidence?: unknown;
  demo: boolean;
  /** Effective thinking level actually passed to the isolated player. */
  thinking: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  gameWindow?: { width: number; height: number; fullscreen: boolean };
  provenance?: RunProvenance;
  /** Present only for attempts executed as part of a matrix plan. */
  matrix?: MatrixRunTag;
  /** Summed provider message usage tokens by category from message_end events. */
  usageTokens?: TokenUsageTotals;
}

export const BENCHMARK_GOAL = "vanilla-victory-milestones-v2";
export const BENCHMARK_PROTOCOL = 2;

export function computeMilestoneScore(m: MilestoneState): number {
  if (m.victory) return 1;
  const missions = Math.min(
    30,
    Math.max(0, Math.floor(Number.isFinite(m.missionsFinished) ? m.missionsFinished : 0)),
  );
  const raw = (m.tutorialDone ? 0.1 : 0) + missions * 0.02;
  return Math.min(0.7, Math.round(raw * 10000) / 10000);
}

/** Two-sided 95% Wilson score interval as fractions in [0, 1]; null when n === 0. */
export function wilson95(
  successes: number,
  total: number,
): { low: number; high: number } | null {
  if (total <= 0) return null;
  const z = 1.959963984540054;
  const p = Math.min(1, Math.max(0, successes / total));
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half =
    (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
}

export type RunPhase =
  | "IDLE"
  | "PREFLIGHT"
  | "SETUP"
  | "BOOTING"
  | "HANDSHAKE"
  | "RUNNING"
  | "PAUSED"
  | "STOPPING"
  | "CLEANUP"
  | "FINISHED"
  | "DEMO"
  | "ERROR";

export interface RunSnapshot {
  phase: RunPhase;
  activity: string;
  paused: boolean;
  status?: RunStatus;
  wallMs: number;
  steps: number;
  errors: number;
  tokens: number;
  llmMs: number;
  toolMs: number;
  gameTimeMs?: number;
  milestones?: MilestoneState;
  providerPauses: number;
  providerPauseMs: number;
  outputTokens?: number;
  generationMs?: number;
  outputTps?: number;
  tpsSamples?: number;
  error?: string;
}

/** Marker written synchronously by the C# bridge before Pathfinder trace game-over exits the process. */
export interface GameOverMarker {
  version: number;
  reason: GameOverReason;
  at: string;
  gameTimeMs?: number;
  detail?: string;
}

export function parseGameOverMarker(value: unknown): GameOverMarker | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const reasons: Record<string, true> = {
    traced: true,
    crashed: true,
    reboot_lockout: true,
    unknown: true,
  };
  if (typeof v.reason !== "string" || !reasons[v.reason]) return null;
  return {
    version: typeof v.version === "number" ? v.version : 1,
    reason: v.reason as GameOverReason,
    at: typeof v.at === "string" ? v.at : "",
    ...(typeof v.gameTimeMs === "number" && Number.isFinite(v.gameTimeMs)
      ? { gameTimeMs: v.gameTimeMs }
      : {}),
    ...(typeof v.detail === "string" ? { detail: v.detail } : {}),
  };
}

export function isGameRejection(value: unknown): boolean {
  return (
    !!value &&
    typeof value === "object" &&
    (value as Record<string, unknown>).ok === false &&
    typeof (value as Record<string, unknown>).reason === "string"
  );
}
