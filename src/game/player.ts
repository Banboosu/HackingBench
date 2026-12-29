import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { Bridge } from "./bridge.js";
import { validateCommand } from "../core/safety.js";
import type {
  ActionView,
  CommandView,
  HubListResult,
  HubReadResult,
  InputView,
  MailListItem,
  MailReadResult,
  PlayerScreenView,
  ReplyResult,
} from "./protocol.js";

export function boundedText(value: unknown, maxBytes = 4096): string {
  const text =
    typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (Buffer.byteLength(text) <= maxBytes) return text;
  return (
    Buffer.from(text)
      .subarray(0, maxBytes - 64)
      .toString("utf8") + "\n[Observation truncated to 4 KiB]"
  );
}

const looseRecordSchema = z.looseObject({});

function sliceChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return chars.slice(0, maxChars).join("") + "...";
}

function trimStringArrayFromFront(value: unknown, keep: number): string[] {
  if (!Array.isArray(value)) return [];
  const strings = value.filter((x): x is string => typeof x === "string");
  return keep <= 0 ? [] : strings.slice(-keep).map((s) => sliceChars(s, 400));
}

function trimTailArray(value: unknown, keep: number): unknown[] {
  if (!Array.isArray(value) || keep <= 0) return [];
  return value.slice(0, keep);
}

/**
 * Serialize a bridge observation as compact JSON that always parses and stays
 * within maxBytes. Never byte-slices serialized JSON: instead trims heavy
 * arrays/strings structurally, keeping newest terminal lines, and falls back to
 * a compact summary object if still over budget.
 */
export function toCompactJson(value: unknown, maxBytes = 6000): string {
  const direct = JSON.stringify(value ?? null);
  if (Buffer.byteLength(direct) <= maxBytes) return direct;

  const root = looseRecordSchema.safeParse(value);
  if (root.success) {
    const value = root.data;
    const terminalResult = looseRecordSchema.safeParse(value.terminal);
    const terminal = terminalResult.success
      ? terminalResult.data
      : undefined;
    const processesResult = looseRecordSchema.safeParse(value.processes);
    const processes = processesResult.success
      ? processesResult.data
      : undefined;
    const tutorialResult = looseRecordSchema.safeParse(value.tutorial);
    const tutorial = tutorialResult.success
      ? tutorialResult.data
      : undefined;

    const candidates: Array<Record<string, unknown>> = [];
    for (const [lineKeep, netKeep, exeKeep, textChars] of [
      [60, 80, 60, 4000],
      [30, 40, 30, 2000],
      [15, 20, 15, 1000],
      [8, 8, 8, 400],
      [4, 4, 4, 160],
      [0, 0, 0, 0],
    ]) {
      const next: Record<string, unknown> = { ...value };
      if ("lines" in value)
        next.lines = trimStringArrayFromFront(value.lines, lineKeep);
      if (terminal)
        next.terminal = {
          ...terminal,
          lines: trimStringArrayFromFront(terminal.lines, lineKeep),
        };
      if (Array.isArray(value.network))
        next.network = trimTailArray(value.network, netKeep);
      if (processes && "exes" in processes)
        next.processes = {
          ...processes,
          exes: trimTailArray(processes.exes, exeKeep),
        };
      if (tutorial)
        next.tutorial = {
          ...tutorial,
          ...(typeof tutorial.text === "string"
            ? { text: sliceChars(tutorial.text, textChars) }
            : {}),
          ...(typeof tutorial.hint === "string"
            ? { hint: sliceChars(tutorial.hint, Math.floor(textChars / 2)) }
            : {}),
        };
      for (const key of ["body", "text"] as const) {
        const fieldValue = next[key];
        if (typeof fieldValue === "string")
          next[key] = sliceChars(fieldValue, textChars);
      }
      candidates.push(next);
    }
    for (const candidate of candidates) {
      const encoded = JSON.stringify(candidate);
      if (Buffer.byteLength(encoded) <= maxBytes) return encoded;
    }

    const shellsResult = looseRecordSchema.safeParse(value.shells);
    const shells = shellsResult.success ? shellsResult.data : undefined;
    const compact = {
      ok: value.ok,
      note: "observation compacted",
      connectedIP: value.connectedIP ?? null,
      connectedName: value.connectedName ?? null,
      cwd: value.cwd ?? null,
      prompt: value.prompt ?? "",
      awaitingInput: value.awaitingInput ?? false,
      inputLocked: value.inputLocked ?? false,
      status: value.status,
      partial: value.partial,
      cmd: value.cmd,
      reason: value.reason,
      shells: shells
        ? {
            count: shells.count ?? 0,
            ips: trimTailArray(shells.ips, 6),
          }
        : undefined,
      proxy: value.proxy ?? null,
      tutorial: tutorial
        ? {
            canContinue: tutorial.canContinue,
            canHint: tutorial.canHint,
            text: sliceChars(String(tutorial.text ?? ""), 400),
          }
        : undefined,
      lines: trimStringArrayFromFront(
        value.lines ?? terminal?.lines,
        8,
      ).map((l) => sliceChars(l, 160)),
    };
    const fallback = JSON.stringify(compact);
    if (Buffer.byteLength(fallback) <= maxBytes) return fallback;
    const minimal = JSON.stringify({
      note: "observation compacted",
      connectedIP: value.connectedIP ?? null,
      prompt: sliceChars(String(value.prompt ?? ""), 120),
      status: value.status,
    });
    return minimal;
  }

  const fallback = JSON.stringify({
    note: "observation compacted",
    value: sliceChars(direct, Math.max(64, maxBytes - 120)),
  });
  if (Buffer.byteLength(fallback) <= maxBytes) return fallback;
  return '{"note":"observation compacted"}';
}

function validatePromptField(field: unknown): string {
  if (
    typeof field !== "string" ||
    field.length > 256 ||
    /[\p{Cc}\p{Cf}]/u.test(field)
  )
    throw new Error("Prompt input must be at most 256 printable characters.");
  return field;
}

function validatePage(offset?: number, limit?: number): void {
  if (
    offset !== undefined &&
    (!Number.isInteger(offset) || offset < 0)
  )
    throw new Error("Pagination offset must be a nonnegative integer.");
  if (
    limit !== undefined &&
    (!Number.isInteger(limit) || limit < 1 || limit > 12000)
  )
    throw new Error("Pagination limit must be an integer from 1 to 12000.");
}

function describeCommandRejection(view: CommandView | undefined): string {
  const reason = view?.reason ?? "unknown";
  const prompt =
    typeof view?.prompt === "string" ? view.prompt.slice(0, 120) : "";
  const awaiting =
    typeof view?.awaitingInput === "boolean" ? view.awaitingInput : false;
  const context = ` Prompt: ${JSON.stringify(prompt)}, awaitingInput: ${awaiting}.`;
  switch (reason) {
    case "awaiting_input":
      return `Command rejected (reason=awaiting_input): the terminal is waiting for interactive input, not a command. Answer with hn_input (use fields for multi-step prompts) or inspect with hn_screen.${context}`;
    case "input_locked":
      return `Command rejected (reason=input_locked): terminal input is currently locked. Wait with hn_wait or follow the tutorial prompts with hn_tutorial/hn_input before retrying.${context}`;
    case "terminal_hidden":
      return `Command rejected (reason=terminal_hidden): the terminal window is hidden. Follow the tutorial via hn_tutorial or hn_wait, then check hn_screen.${context}`;
    case "blocked_command":
      return `Command rejected (reason=blocked_command): blocked by the benchmark command safety policy (debug/cheat/policy-blocked command).${context}`;
    case "not_ready":
      return `Command rejected (reason=not_ready): game OS or terminal is not ready yet (booting or busy). Wait via hn_wait and retry.${context}`;
    default:
      return `Command rejected by bridge (reason=${reason}). Do not retry blindly; inspect current state with hn_screen.${context}`;
  }
}

export interface HubAcceptResult {
  ok: boolean;
  accepted?: string;
  title?: string;
}

export type HubResult = HubListResult | HubReadResult | HubAcceptResult;
export type ShellActionResult = ActionView & {
  action?: string;
  affected?: number;
};

export class Player {
  constructor(private bridge: Bridge) {}

  async screen(signal?: AbortSignal): Promise<PlayerScreenView> {
    return this.bridge.call<PlayerScreenView>("bench.screen", {}, signal);
  }

  async cmd(
    input: string,
    signal?: AbortSignal,
    maxWaitMs?: number,
  ): Promise<CommandView> {
    const cmd = validateCommand(input);
    const requested = maxWaitMs ?? 4000;
    const budget = Number.isFinite(requested)
      ? Math.min(20000, Math.max(500, requested))
      : 4000;
    const result = await this.bridge.call<CommandView>(
      "bench.command",
      { cmd, maxWaitMs: budget },
      signal,
      budget + 12000,
    );
    if (!result || result.ok === false || result.status === "rejected")
      throw new Error(describeCommandRejection(result));
    return {
      ...result,
      cmd: typeof result.cmd === "string" ? result.cmd : cmd,
      lines: Array.isArray(result.lines)
        ? result.lines.filter((l): l is string => typeof l === "string")
        : [],
    };
  }

  async input(
    text: string | string[],
    signal?: AbortSignal,
  ): Promise<InputView> {
    if (Array.isArray(text)) {
      if (text.length < 1 || text.length > 8)
        throw new Error("Prompt fields must contain 1–8 input strings.");
      const fields = text.map(validatePromptField);
      return this.bridge.call<InputView>(
        "bench.input",
        { fields },
        signal,
        Math.max(15000, fields.length * 7000 + 8000),
      );
    }
    const field = validatePromptField(text);
    return this.bridge.call<InputView>(
      "bench.input",
      { text: field },
      signal,
      Math.max(15000, 1 * 7000 + 8000),
    );
  }

  async shell(
    action: "overload" | "cancel" | "exit",
    signal?: AbortSignal,
  ): Promise<ShellActionResult> {
    if (!["overload", "cancel", "exit"].includes(action))
      throw new Error("Unknown shell action.");
    return this.bridge.call<ShellActionResult>(
      "bench.shell",
      { action },
      signal,
    );
  }

  async wait(
    seconds: number,
    signal?: AbortSignal,
  ): Promise<PlayerScreenView> {
    if (!Number.isFinite(seconds) || seconds < 0.1 || seconds > 30)
      throw new Error("Wait must be 0.1–30 seconds.");
    await delay(seconds * 1000, undefined, { signal });
    return this.screen(signal);
  }

  async tutorial(
    action: "continue" | "hint",
    signal?: AbortSignal,
  ): Promise<ActionView> {
    if (!["continue", "hint"].includes(action))
      throw new Error("Unknown tutorial button.");
    return this.bridge.call<ActionView>(
      "bench.tutorial",
      { action },
      signal,
    );
  }

  async mail(
    action: "list" | "read",
    id?: string,
    signal?: AbortSignal,
    offset?: number,
    limit?: number,
  ): Promise<{ ok: true; mails: MailListItem[] } | MailReadResult> {
    if (!["list", "read"].includes(action))
      throw new Error("Mail action must be list or read.");
    if (
      action === "read" &&
      (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id))
    )
      throw new Error(
        "Mail read requires a valid mail id handle returned by hn_mail list.",
      );
    validatePage(offset, limit);
    return this.bridge.call<
      { ok: true; mails: MailListItem[] } | MailReadResult
    >(
      "bench.mail",
      {
        action,
        id,
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
      signal,
    );
  }

  async reply(
    id: string,
    answer: string,
    signal?: AbortSignal,
  ): Promise<ReplyResult> {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id))
      throw new Error("Reply requires a valid mail id from hn_mail list.");
    if (typeof answer !== "string" || answer.length > 2000)
      throw new Error("Invalid mail reply answer.");
    return this.bridge.call<ReplyResult>(
      "bench.reply",
      { id, answer },
      signal,
    );
  }

  async hub(
    action: "list" | "read" | "accept",
    id?: string,
    signal?: AbortSignal,
    offset?: number,
    limit?: number,
  ): Promise<HubResult> {
    if (!["list", "read", "accept"].includes(action))
      throw new Error("Hub action must be list, read, or accept.");
    if (typeof id === "string" && id.startsWith("dhs:"))
      throw new Error(
        "DLC hub boards (dhs:) are not part of this base-campaign benchmark; use listing or contract IDs.",
      );
    if (
      action !== "list" &&
      (typeof id !== "string" ||
        !/^(listing|contract):[A-Za-z0-9_.:-]{1,120}$/.test(id))
    )
      throw new Error(
        "Use a valid listing or contract ID returned by hn_hub list.",
      );
    validatePage(offset, limit);
    return this.bridge.call<HubResult>(
      "bench.hub",
      {
        action,
        ...(id !== undefined ? { id } : {}),
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      },
      signal,
    );
  }

  async capture(
    signal?: AbortSignal,
  ): Promise<{ data: string; mimeType: string }> {
    const image = await this.bridge.call<{
      data?: string;
      mimeType?: string;
    }>("bench.capture", {}, signal);
    if (
      image.mimeType !== "image/png" ||
      typeof image.data !== "string" ||
      image.data.length > 16_000_000
    )
      throw new Error("Invalid or oversized game screenshot.");
    return { data: image.data, mimeType: image.mimeType };
  }
}
