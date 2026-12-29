import { createHash } from "node:crypto";
import { z } from "zod";
import { configSchema, validateEndpoint, type BenchConfig } from "../config.js";
import {
  BENCHMARK_GOAL,
  wilson95,
  type RunResult,
  type TokenUsageTotals,
} from "./benchmark.js";

/** Partial BenchConfig overrides allowed inside matrix `defaults` or a cell. */
const overrideShape = {
  gameSource: z.string(),
  piExecutable: z.string(),
  api: z.enum(["openai-completions", "openai-responses", "anthropic-messages"]),
  baseUrl: z.string().min(1).max(2048),
  model: z.string().min(1).max(256),
  thinking: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
  contextWindow: z.number().int(),
  maxOutputTokens: z.number().int(),
  knowledge: z.enum(["L0", "L1"]),
  observation: z.enum(["text", "text+image"]),
  gameWindowWidth: z.number().int(),
  gameWindowHeight: z.number().int(),
  gameFullscreen: z.boolean(),
  skipIntro: z.boolean(),
} as const;

const overrideSchema = z.object(overrideShape).partial().strict();

export const pricingSchema = z
  .object({
    /** Price per 1,000,000 uncached input tokens. */
    inputPerMillion: z.number().finite().nonnegative(),
    /** Price per 1,000,000 output tokens. */
    outputPerMillion: z.number().finite().nonnegative(),
    /** Defaults to inputPerMillion when omitted. */
    cacheReadPerMillion: z.number().finite().nonnegative().optional(),
    /** Defaults to inputPerMillion when omitted. */
    cacheWritePerMillion: z.number().finite().nonnegative().optional(),
    currency: z.string().min(1).max(8).default("USD"),
  })
  .strict();

export type MatrixPricing = z.infer<typeof pricingSchema>;

export const pausePolicySchema = z
  .object({
    /** Max automatic `resume()` attempts per provider pause episode budget per attempt. */
    maxAutoResumes: z.number().int().min(0).max(50).default(3),
    /** Backoff delays (ms) before successive auto-resume attempts. */
    backoffMs: z
      .array(z.number().int().min(0).max(300000))
      .min(1)
      .max(20)
      .default([2000, 5000, 15000]),
  })
  .strict()
  .default({ maxAutoResumes: 3, backoffMs: [2000, 5000, 15000] });

export const matrixCellSchema = overrideSchema
  .extend({
    id: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,48}$/)
      .optional(),
    label: z.string().min(1).max(100).optional(),
    repeat: z.number().int().min(1).max(10000).optional(),
  })
  .strict();

export const matrixSpecSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    repeats: z.number().int().min(1).max(10000).default(10),
    /** Automatic retries per logical repeat ONLY for infra_error outcomes. */
    infraRetries: z.number().int().min(0).max(10).default(1),
    /** Single machine is serialized by the game lock; >1 is rejected honestly. */
    concurrency: z.literal(1).default(1),
    /** Optional infra watchdog per attempt (0 = disabled, never cuts off model by default). */
    maxAttemptWallMs: z.number().int().min(0).max(86_400_000).default(0),
    kValues: z
      .array(z.number().int().min(1).max(10000))
      .min(1)
      .max(30)
      .default([1, 2]),
    pausePolicy: pausePolicySchema,
    pricing: pricingSchema.optional(),
    defaults: overrideSchema.default({}),
    cells: z.array(matrixCellSchema).min(1).max(500),
  })
  .strict();

export type MatrixSpec = z.infer<typeof matrixSpecSchema>;

export interface ResolvedMatrixCell {
  slot: number;
  slotId: string;
  label: string;
  repeat: number;
  config: BenchConfig;
}

export interface MatrixPlan {
  spec: MatrixSpec;
  planId: string;
  cells: ResolvedMatrixCell[];
  /** Sorted unique k values for pass@k / pass^k, always containing 1. */
  kValues: number[];
  totalRepeats: number;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Build and validate a matrix plan from parsed JSON and the operator's base config.
 * Cell overrides are merged onto `defaults` then `baseConfig` and validated through
 * the exact same `configSchema` + `validateEndpoint` used by `/start`.
 */
export function buildMatrixPlan(
  input: unknown,
  baseConfig: BenchConfig,
): MatrixPlan {
  const spec = matrixSpecSchema.parse(input);
  const defaultsClean = stripUndefined(spec.defaults);
  const seenIds = new Set<string>();
  const seenConfigs = new Map<string, number>();
  const cells: ResolvedMatrixCell[] = spec.cells.map((raw, index) => {
    const { id, label, repeat, ...overrides } = raw;
    const merged = configSchema.parse({
      ...baseConfig,
      ...defaultsClean,
      ...stripUndefined(overrides as Record<string, unknown>),
    });
    validateEndpoint(merged.baseUrl);
    const slotId = id ?? `s${index}`;
    if (seenIds.has(slotId))
      throw new Error(`Duplicate matrix cell id "${slotId}". Give each cell a unique id.`);
    seenIds.add(slotId);
    const fingerprint = sha256Hex(canonicalJson(merged));
    const priorIndex = seenConfigs.get(fingerprint);
    if (priorIndex !== undefined)
      throw new Error(
        `Matrix cell #${index} (id ${slotId}) resolves to the exact same BenchConfig as cell #${priorIndex}. Merge them into one cell with higher repeat instead of duplicating slots.`,
      );
    seenConfigs.set(fingerprint, index);
    return {
      slot: index,
      slotId,
      repeat: repeat ?? spec.repeats,
      label:
        label ??
        `${merged.model} · ${merged.thinking} · ${merged.knowledge} · ${merged.observation}${merged.skipIntro ? " · skip-intro" : ""}`,
      config: merged,
    };
  });

  const kValues = Array.from(new Set([1, ...spec.kValues])).sort((a, b) => a - b);
  const totalRepeats = cells.reduce((sum, c) => sum + c.repeat, 0);

  // Only fields that change attempt identity belong in planId. Tweaking prices,
  // pause policy, k values or infraRetries budget must NOT force re-running runs.
  const identityPayload = {
    name: spec.name,
    cells: cells.map((c) => ({
      slotId: c.slotId,
      repeat: c.repeat,
      config: c.config,
    })),
  };
  const planId = `${spec.name}-${sha256Hex(canonicalJson(identityPayload)).slice(0, 12)}`;

  return { spec, planId, cells, kValues, totalRepeats };
}

export const MATRIX_RUN_ID_RE = /^m-[0-9a-f]{32}$/;

/** Deterministic runId per (planId, slotId, logical repeat, non-interrupted try index). */
export function matrixRunId(
  planId: string,
  slotId: string,
  repeat: number,
  infraTry: number,
): string {
  return `m-${sha256Hex(`${planId}\n${slotId}\n${repeat}\n${infraTry}`).slice(0, 32)}`;
}

/** Ratio C(r, k) / C(n, k) computed as a stable product in [0, 1] (never overflows). */
export function combinationRatio(n: number, r: number, k: number): number {
  if (k <= 0) return 1;
  if (n < k || r < k || n <= 0 || r < 0) return 0;
  if (r === n) return 1;
  let p = 1;
  for (let i = 0; i < k; i++) p *= (r - i) / (n - i);
  return Math.min(1, Math.max(0, p));
}

/** Unbiased HumanEval pass@k estimator: 1 - C(n-c, k) / C(n, k), or null when n < k. */
export function passAtK(n: number, c: number, k: number): number | null {
  if (k < 1 || n < k || n <= 0) return null;
  return 1 - combinationRatio(n, n - c, k);
}

/** Unbiased pass^k (all k succeed) estimator: C(c, k) / C(n, k), or null when n < k. */
export function passAllK(n: number, c: number, k: number): number | null {
  if (k < 1 || n < k || n <= 0) return null;
  return combinationRatio(n, c, k);
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Last write wins per runId so re-running an interrupted deterministic runId cleanly supersedes it. */
export function dedupeResultsByRunId(records: RunResult[]): RunResult[] {
  const map = new Map<string, RunResult>();
  for (const r of records) {
    if (r && typeof r.runId === "string") map.set(r.runId, r);
  }
  return Array.from(map.values());
}

export interface LogicalSlotProgress {
  slotId: string;
  slot: number;
  /** 1-based logical repeat number. */
  repeat: number;
  complete: boolean;
  /** Next 0-based non-interrupted attempt index to execute when incomplete. */
  nextInfraTry: number;
  /** First non-infra_error outcome, or last infra_error once budget exhausted. */
  representative?: RunResult;
  attempts: RunResult[];
  interruptedCount: number;
}

export interface MatrixProgress {
  slots: LogicalSlotProgress[];
  completedLogical: number;
  totalLogical: number;
  representativeResults: RunResult[];
  /** All recorded non-cancelled, non-preflight_failed attempts for this plan (after runId dedupe). */
  rawAttempts: RunResult[];
  /** Recorded `cancelled` attempts (operator stops) for this plan; never counted in model stats. */
  interruptedAttempts: RunResult[];
  /** Records tagged with this planId that do not match any planned (slotId, repeat). */
  unmatchedRecords: RunResult[];
}

function isCountableAttempt(r: RunResult): boolean {
  // Only operator stops (`cancelled`) and demo runs do not consume infra budget.
  return !r.demo && r.status !== "cancelled";
}

/** True when a status belongs in the pass-rate denominator (same rule as report.ts). */
export function inPassDenominator(r: RunResult): boolean {
  return !r.demo && r.status !== "infra_error" && r.status !== "preflight_failed";
}

/**
 * Evaluate one logical repeat slot from its recorded, runId-deduped attempt group.
 * Shared by full reduction and incremental per-attempt scheduler updates.
 */
export function evaluateLogicalSlot(
  slotId: string,
  repeat: number,
  group: RunResult[],
  infraRetries: number,
  slotIndex = 0,
): LogicalSlotProgress & { interrupted: RunResult[] } {
  const sorted = [...group].sort(
    (a, b) =>
      (a.matrix?.infraTry ?? 0) - (b.matrix?.infraTry ?? 0) ||
      a.startedAt.localeCompare(b.startedAt),
  );
  const attempts = sorted.filter(isCountableAttempt);
  const interrupted = sorted.filter((g) => !isCountableAttempt(g));

  const finalOutcome = attempts.find(
    (a) => a.status !== "infra_error" && a.status !== "preflight_failed",
  );
  let complete = false;
  let representative: RunResult | undefined;
  if (finalOutcome) {
    complete = true;
    representative = finalOutcome;
  } else if (attempts.length > 0 && attempts.length >= 1 + infraRetries) {
    complete = true;
    representative = attempts[attempts.length - 1];
  }
  return {
    slotId,
    slot: slotIndex,
    repeat,
    complete,
    nextInfraTry: attempts.length,
    ...(representative ? { representative } : {}),
    attempts,
    interruptedCount: interrupted.length,
    interrupted,
  };
}

/**
 * Pure reduction from matrix-local persisted attempts to logical repeat progress.
 * - `cancelled` (operator stop) never completes a slot and does not consume infra budget.
 * - `infra_error` is retried up to `infraRetries` extra times; only when budget is
 *   exhausted does an `infra_error` become the representative outcome.
 * - Any non-`infra_error` outcome is final for that logical repeat and never re-run.
 */
export function reduceMatrixProgress(
  plan: MatrixPlan,
  allRecords: RunResult[],
): MatrixProgress {
  const deduped = dedupeResultsByRunId(
    allRecords.filter((r) => r.matrix?.planId === plan.planId && !r.demo),
  );
  const bySlotRepeat = new Map<string, RunResult[]>();
  const planSlots = new Set<string>();
  for (const cell of plan.cells)
    for (let r = 1; r <= cell.repeat; r++) planSlots.add(`${cell.slotId}\n${r}`);

  for (const rec of deduped) {
    const key = `${rec.matrix!.slot}\n${rec.matrix!.repeat}`;
    const list = bySlotRepeat.get(key);
    if (list) list.push(rec);
    else bySlotRepeat.set(key, [rec]);
  }

  const slots: LogicalSlotProgress[] = [];
  const representativeResults: RunResult[] = [];
  const rawAttempts: RunResult[] = [];
  const interruptedAttempts: RunResult[] = [];
  let completedLogical = 0;

  for (const cell of plan.cells) {
    for (let r = 1; r <= cell.repeat; r++) {
      const group = bySlotRepeat.get(`${cell.slotId}\n${r}`) ?? [];
      const evaluated = evaluateLogicalSlot(cell.slotId, r, group, plan.spec.infraRetries, cell.slot);
      rawAttempts.push(...evaluated.attempts);
      interruptedAttempts.push(...evaluated.interrupted);
      if (evaluated.complete) completedLogical++;
      if (evaluated.representative) representativeResults.push(evaluated.representative);
      slots.push(evaluated);
    }
  }

  const unmatchedRecords = deduped.filter(
    (rec) => !planSlots.has(`${rec.matrix!.slot}\n${rec.matrix!.repeat}`),
  );

  return {
    slots,
    completedLogical,
    totalLogical: plan.totalRepeats,
    representativeResults,
    rawAttempts,
    interruptedAttempts,
    unmatchedRecords,
  };
}

export interface EstimateInterval {
  low: number;
  high: number;
}

export interface PassAt1Stat {
  successes: number;
  valid: number;
  rate: number | null;
  ci95: EstimateInterval | null;
}

export interface KEstimate {
  k: number;
  value: number | null;
}

export interface CostSummary {
  currency: string;
  amount: number;
  /** True when some attempts lacked fine-grained usageTokens and used totals fallback. */
  approximate: boolean;
}

export interface TokenSummary {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  runsWithUsage: number;
  runsMissingUsage: number;
}

export interface StatusCounts {
  success: number;
  game_over: number;
  gave_up: number;
  infra_error: number;
  preflight_failed: number;
  cancelled: number;
}

function emptyUsage(): TokenUsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function usageOf(r: RunResult): { usage: TokenUsageTotals; approximate: boolean } {
  if (r.usageTokens) return { usage: r.usageTokens, approximate: false };
  const output = Math.max(0, r.outputTokens ?? 0);
  const input = Math.max(0, (r.tokens ?? 0) - output);
  return {
    usage: { input, output, cacheRead: 0, cacheWrite: 0 },
    approximate: true,
  };
}

export function estimateCostForRecords(
  records: RunResult[],
  pricing?: MatrixPricing,
): { tokens: TokenSummary; cost?: CostSummary } {
  const sum = emptyUsage();
  let runsWithUsage = 0;
  let runsMissingUsage = 0;
  let amount = 0;
  let approximate = false;
  for (const r of records) {
    const { usage, approximate: approx } = usageOf(r);
    sum.input += usage.input;
    sum.output += usage.output;
    sum.cacheRead += usage.cacheRead;
    sum.cacheWrite += usage.cacheWrite;
    if (r.usageTokens) runsWithUsage++;
    else runsMissingUsage++;
    if (approx) approximate = true;
    if (pricing) {
      const cacheReadRate = pricing.cacheReadPerMillion ?? pricing.inputPerMillion;
      const cacheWriteRate = pricing.cacheWritePerMillion ?? pricing.inputPerMillion;
      amount +=
        (usage.input * pricing.inputPerMillion +
          usage.output * pricing.outputPerMillion +
          usage.cacheRead * cacheReadRate +
          usage.cacheWrite * cacheWriteRate) /
        1_000_000;
    }
  }
  return {
    tokens: {
      ...sum,
      total: sum.input + sum.output + sum.cacheRead + sum.cacheWrite,
      runsWithUsage,
      runsMissingUsage,
    },
    ...(pricing
      ? {
          cost: {
            currency: pricing.currency,
            amount: Math.round(amount * 1e6) / 1e6,
            approximate,
          },
        }
      : {}),
  };
}

function computePassAt1(records: RunResult[]): PassAt1Stat {
  const validRecords = records.filter(inPassDenominator);
  const successes = validRecords.filter((r) => r.status === "success").length;
  const valid = validRecords.length;
  if (!valid) return { successes, valid, rate: null, ci95: null };
  return {
    successes,
    valid,
    rate: successes / valid,
    ci95: wilson95(successes, valid),
  };
}

function computeStatusCounts(records: RunResult[]): StatusCounts {
  return {
    success: records.filter((r) => r.status === "success").length,
    game_over: records.filter((r) => r.status === "game_over").length,
    gave_up: records.filter((r) => r.status === "gave_up").length,
    infra_error: records.filter((r) => r.status === "infra_error").length,
    preflight_failed: records.filter((r) => r.status === "preflight_failed").length,
    cancelled: records.filter((r) => r.status === "cancelled").length,
  };
}

export interface MatrixCellSummary {
  slot: number;
  slotId: string;
  label: string;
  model: string;
  endpoint: string;
  thinking: string;
  knowledge: string;
  observation: string;
  skipIntro: boolean;
  target: number;
  completed: number;
  remaining: number;
  infraRetriesUsed: number;
  status: StatusCounts;
  passAt1: PassAt1Stat;
  passAtK: KEstimate[];
  passAllK: KEstimate[];
  meanScore: number | null;
  medianWallMs: number | null;
  cost?: CostSummary;
}

export interface MatrixGoalSummary {
  goal: string;
  cells: number;
  completed: number;
  target: number;
  status: StatusCounts;
  passAt1: PassAt1Stat;
  passAtK: KEstimate[];
  passAllK: KEstimate[];
  meanScore: number | null;
  tokens: TokenSummary;
  cost?: CostSummary;
}

export interface MatrixSummary {
  name: string;
  planId: string;
  state: "running" | "completed" | "interrupted" | "partial";
  generatedAt: string;
  completedLogical: number;
  totalLogical: number;
  rawAttemptCount: number;
  infraRetriesUsed: number;
  interruptedExcluded: number;
  unmatchedRecordCount: number;
  overall: {
    status: StatusCounts;
    passAt1: PassAt1Stat;
    macroCellPassAt1: number | null;
    macroCellsIncluded: number;
    passAtK: KEstimate[];
    passAllK: KEstimate[];
    meanScore: number | null;
    tokens: TokenSummary;
    cost?: CostSummary;
  };
  goals: MatrixGoalSummary[];
  cells: MatrixCellSummary[];
}

function mean(values: number[]): number | null {
  if (!values.length) return null;
  return Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10000) / 10000;
}

export function computeMatrixSummary(
  plan: MatrixPlan,
  allRecords: RunResult[],
  options: { state?: MatrixSummary["state"]; generatedAt?: string } = {},
): { summary: MatrixSummary; progress: MatrixProgress } {
  const progress = reduceMatrixProgress(plan, allRecords);
  const pricing = plan.spec.pricing;
  const rep = progress.representativeResults;

  const cells: MatrixCellSummary[] = plan.cells.map((cell) => {
    const cellSlots = progress.slots.filter((s) => s.slotId === cell.slotId);
    const completeSlots = cellSlots.filter((s) => s.complete);
    const reps = completeSlots
      .map((s) => s.representative!)
      .filter(Boolean);
    const valid = reps.filter(inPassDenominator);
    const scores = valid.map((r) => r.score);
    const rawAttempts = cellSlots.flatMap((s) => s.attempts);
    const startedSlots = cellSlots.filter((s) => s.attempts.length > 0).length;
    const cellKs = Array.from(new Set([...plan.kValues, cell.repeat])).sort((a, b) => a - b);
    return {
      slot: cell.slot,
      slotId: cell.slotId,
      label: cell.label,
      model: cell.config.model,
      endpoint: cell.config.baseUrl,
      thinking: cell.config.thinking,
      knowledge: cell.config.knowledge,
      observation: cell.config.observation,
      skipIntro: cell.config.skipIntro,
      target: cell.repeat,
      completed: completeSlots.length,
      remaining: cell.repeat - completeSlots.length,
      infraRetriesUsed: rawAttempts.length - startedSlots,
      status: computeStatusCounts(reps),
      passAt1: computePassAt1(reps),
      passAtK: plan.kValues.map((k) => ({
        k,
        value: passAtK(valid.length, valid.filter((r) => r.status === "success").length, k),
      })),
      passAllK: cellKs.map((k) => ({
        k,
        value: passAllK(valid.length, valid.filter((r) => r.status === "success").length, k),
      })),
      meanScore: mean(scores),
      medianWallMs: median(valid.map((r) => r.wallMs)),
      ...(pricing ? { cost: estimateCostForRecords(rawAttempts, pricing).cost! } : {}),
    };
  });

  const goals = Array.from(new Set(rep.map((r) => r.goal))).sort().map((goal) => {
    const goalReps = rep.filter((r) => r.goal === goal);
    const goalRaw = progress.rawAttempts.filter((r) => r.goal === goal);
    const valid = goalReps.filter(inPassDenominator);
    const c = valid.filter((r) => r.status === "success").length;
    const goalCells = new Set(
      rep.filter((r) => r.goal === goal).map((r) => r.matrix?.slot ?? ""),
    );
    const { tokens, cost } = estimateCostForRecords(goalRaw, pricing);
    return {
      goal,
      cells: goalCells.size,
      completed: goalReps.length,
      target: goal === BENCHMARK_GOAL ? plan.totalRepeats : goalReps.length,
      status: computeStatusCounts(goalReps),
      passAt1: computePassAt1(goalReps),
      passAtK: plan.kValues.map((k) => ({ k, value: passAtK(valid.length, c, k) })),
      passAllK: plan.kValues.map((k) => ({ k, value: passAllK(valid.length, c, k) })),
      meanScore: mean(valid.map((r) => r.score)),
      tokens,
      ...(cost ? { cost } : {}),
    };
  });

  const overallValid = rep.filter(inPassDenominator);
  const overallSuccesses = overallValid.filter((r) => r.status === "success").length;
  const cellsWithRate = cells.filter((c) => c.passAt1.rate !== null);
  const { tokens, cost } = estimateCostForRecords(progress.rawAttempts, pricing);
  const defaultState: MatrixSummary["state"] =
    progress.completedLogical >= progress.totalLogical
      ? "completed"
      : options.state ?? (progress.completedLogical > 0 ? "partial" : "partial");

  return {
    progress,
    summary: {
      name: plan.spec.name,
      planId: plan.planId,
      state: options.state ?? defaultState,
      generatedAt: options.generatedAt ?? new Date().toISOString(),
      completedLogical: progress.completedLogical,
      totalLogical: progress.totalLogical,
      rawAttemptCount: progress.rawAttempts.length,
      infraRetriesUsed: cells.reduce((s, c) => s + c.infraRetriesUsed, 0),
      interruptedExcluded: progress.interruptedAttempts.length,
      unmatchedRecordCount: progress.unmatchedRecords.length,
      overall: {
        status: computeStatusCounts(rep),
        passAt1: computePassAt1(rep),
        macroCellPassAt1: mean(cellsWithRate.map((c) => c.passAt1.rate!)),
        macroCellsIncluded: cellsWithRate.length,
        passAtK: plan.kValues.map((k) => ({
          k,
          value: passAtK(overallValid.length, overallSuccesses, k),
        })),
        passAllK: plan.kValues.map((k) => ({
          k,
          value: passAllK(overallValid.length, overallSuccesses, k),
        })),
        meanScore: mean(overallValid.map((r) => r.score)),
        tokens,
        ...(cost ? { cost } : {}),
      },
      goals,
      cells,
    },
  };
}

function fmtRate(rate: number | null): string {
  return rate === null ? "—" : `${(rate * 100).toFixed(1)}%`;
}

function fmtPassAt1(stat: PassAt1Stat): string {
  if (stat.rate === null || !stat.ci95) return "— (0)";
  return `${(stat.rate * 100).toFixed(1)}% (${Math.round(stat.ci95.low * 100)}–${Math.round(stat.ci95.high * 100)}%) [${stat.successes}/${stat.valid}]`;
}

function fmtKRow(items: KEstimate[]): string {
  return items.map((it) => `k=${it.k}: ${it.value === null ? "—" : fmtRate(it.value)}`).join(" · ");
}

function escCell(text: unknown): string {
  return String(text ?? "").replace(/[|\r\n]/g, " ");
}

/** Render a human-readable, self-documenting Markdown report for a matrix. */
export function renderMatrixMarkdown(
  plan: MatrixPlan,
  summary: MatrixSummary,
  progress: MatrixProgress,
): string {
  const lines: string[] = [
    `# 矩阵评测报告 — ${summary.name}`,
    "",
    `- **planId**: \`${summary.planId}\`（矩阵运行目录：\`runtime/matrices/${summary.planId}/\`）`,
    `- **状态**: \`${summary.state}\` · 生成时间 ${summary.generatedAt}`,
    `- **逻辑重复进度**: ${summary.completedLogical} / ${summary.totalLogical} 完成；已记录非中断原始尝试 ${summary.rawAttemptCount} 次（其中额外基建补跑 ${summary.infraRetriesUsed} 次）；已排除操作员中断（\`cancelled\`）${summary.interruptedExcluded} 次。`,
  ];
  if (summary.unmatchedRecordCount > 0)
    lines.push(`- **警告**: 有 ${summary.unmatchedRecordCount} 条带本 planId 的历史记录不属于当前任何 (slotId, repeat)，未计入统计。`);

  lines.push(
    "",
    "## 总体汇总",
    "",
    `- **总体 pass@1（合并所有代表结果）**: ${fmtPassAt1(summary.overall.passAt1)}`,
    `- **单元平均 pass@1（各 cell 通过率的无权平均，已完成的 ${summary.overall.macroCellsIncluded}/${plan.cells.length} 个单元）**: ${fmtRate(summary.overall.macroCellPassAt1)}`,
    `- **状态计数（代表结果）**: success=${summary.overall.status.success}，game_over=${summary.overall.status.game_over}，gave_up=${summary.overall.status.gave_up}，infra_error=${summary.overall.status.infra_error}，preflight_failed=${summary.overall.status.preflight_failed}`,
    `- **平均里程碑分**: ${summary.overall.meanScore ?? "—"}`,
    `- **pass@k（无偏估计）**: ${fmtKRow(summary.overall.passAtK)}`,
    `- **pass^k（全对无偏估计，按 kValues）**: ${fmtKRow(summary.overall.passAllK)}`,
    `- **累计 token 消耗（含基建重试）**: input=${summary.overall.tokens.input}，output=${summary.overall.tokens.output}，cacheRead=${summary.overall.tokens.cacheRead}，cacheWrite=${summary.overall.tokens.cacheWrite}，total=${summary.overall.tokens.total}`,
  );
  if (summary.overall.cost)
    lines.push(
      `- **估算费用（含所有重试消耗）**: ${summary.overall.cost.amount.toFixed(4)} ${summary.overall.cost.currency}${summary.overall.cost.approximate ? "（部分运行缺少细分 usage，按下界近似）" : ""}`,
    );

  lines.push(
    "",
    "## 按任务（goal）汇总",
    "",
    "| goal | 完成/目标 | pass@1 (95% CI) [c/n] | 团灭 | 放弃 | 代表infra/pf | 平均分 | pass@k | pass^k |",
    "|---|---:|---|---:|---:|---:|---:|---|---|",
  );
  for (const g of summary.goals) {
    lines.push(
      `| ${escCell(g.goal)} | ${g.completed}/${g.target} | ${fmtPassAt1(g.passAt1)} | ${g.status.game_over} | ${g.status.gave_up} | ${g.status.infra_error}/${g.status.preflight_failed} | ${g.meanScore ?? "—"} | ${escCell(fmtKRow(g.passAtK))} | ${escCell(fmtKRow(g.passAllK))} |`,
    );
  }
  if (!summary.goals.length) lines.push("| （尚无完成的代表结果） | 0/0 | — | 0 | 0 | 0/0 | — | — | — |");

  lines.push(
    "",
    "## 单元明细（Slot cells）",
    "",
    "| Slot | 模型与设置 | 完成/目标 | pass@1 (95% CI) [c/n] | 团灭 | 放弃 | 代表infra/pf | 补跑次数 | 平均分 | pass@k | pass^k（含 k=repeat） | 估算费用 |",
    "|---|---|---:|---|---:|---:|---:|---:|---:|---|---|---|",
  );
  for (const c of summary.cells) {
    const settings = `${c.model} · think:${c.thinking} · ${c.knowledge} · ${c.observation}${c.skipIntro ? " · skip-intro" : ""}`;
    lines.push(
      `| ${escCell(c.slotId)} | ${escCell(settings)} | ${c.completed}/${c.target} | ${fmtPassAt1(c.passAt1)} | ${c.status.game_over} | ${c.status.gave_up} | ${c.status.infra_error}/${c.status.preflight_failed} | ${c.infraRetriesUsed} | ${c.meanScore ?? "—"} | ${escCell(fmtKRow(c.passAtK))} | ${escCell(fmtKRow(c.passAllK))} | ${c.cost ? `${c.cost.amount.toFixed(4)} ${c.cost.currency}` : "—"} |`,
    );
  }

  if (summary.state !== "completed") {
    const pending = progress.slots.filter((s) => !s.complete);
    lines.push("", "## 尚未完成的逻辑重复项", "");
    if (!pending.length) lines.push("（无）");
    else {
      lines.push(
        `共 ${pending.length} 项未完成（恢复执行同一 matrix 文件会自动只跑这些缺额）。前 20 项：`,
        "",
        ...pending.slice(0, 20).map(
          (s) => `- \`${s.slotId}\` 第 ${s.repeat} 次重复（已进行 ${s.attempts.length} 次非中断尝试）`,
        ),
      );
    }
  }

  lines.push(
    "",
    "---",
    "",
    "### 统计与口径说明",
    "",
    "- **代表结果（每个逻辑重复项只贡献 1 个）**：同一 `(slot, repeat)` 若出现 `infra_error` 或开局前失败（`preflight_failed`），按 `infraRetries` 上限自动补跑。一旦得到正式对局结果（`success` / `game_over` / `gave_up`）即作为该逻辑重复项的最终代表结果（模型真实成败绝不重跑）；若所有尝试均为基建/开局前失败直至预算耗尽，取最后一次作为代表结果。若连续 3 次尝试都在开局前失败（`preflight_failed`）且中间没有任何一次进入正式模型游玩，调度器触发熔断提前停止整个批次（`state = \"partial\"`），防止环境损坏时无限空转。",
    "- **通过率分母**：`pass@1 = c / n`（95% Wilson 置信区间），其中 `n` 为代表结果中属于 `success` / `game_over` / `gave_up` 的数量，`c` 为 `success` 数量（与全局 `report.ts` 口径一致，排除 `infra_error` 与 `preflight_failed`）。`game_over`、`gave_up` 均计入分母；`代表infra/pf` 列分别为代表结果中 `infra_error` / `preflight_failed` 的次数（均不进分母），“补跑次数”列显示超出首次尝试的额外执行总数。",
    "- **操作员中断**：矩阵收到中断信号时正在运行的尝试会记为 `cancelled` 写入矩阵私有 `results.jsonl`（不写入全局 `results.jsonl`），**既不计入模型失败，也不消耗基建补跑预算**；再次执行时会重新跑这些缺额。",
    "- **pass@k 与 pass^k 公式**：`pass@k = 1 - C(n-c, k) / C(n, k)`（HumanEval 无偏估计）；`pass^k = C(c, k) / C(n, k)`（随机抽 k 次全部成功的无偏估计，衡量稳定性）。当 `n < k` 时显示 `—`（样本不足，不做外推）。单元表的 `pass^k` 列额外包含 `k = cell.repeat` 的全批次全对率。",
    "- **成本口径**：费用与 token 消耗按矩阵内所有已落盘的非中断原始尝试累加（包含基建重试花掉的 token，不虚报成本）。未指定 `cacheReadPerMillion` / `cacheWritePerMillion` 时默认按 `inputPerMillion` 计费。",
    "",
  );
  return lines.join("\n");
}
