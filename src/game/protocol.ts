import type { GameOverReason, MilestoneState } from "../core/benchmark.js";

export const BRIDGE_PROTOCOL_VERSION = 2;

/**
 * NamedPipe bridge methods. The server authenticates each connection once and
 * binds a role to it:
 * - role "player": allowed ONLY for PLAYER_BRIDGE_METHODS (never judge/menu/cheat).
 * - role "control": allowed for PLAYER_BRIDGE_METHODS plus CONTROL_BRIDGE_METHODS.
 * No upstream HNPF Executor methods are compiled into or reachable from the bridge.
 */
export const BridgeMethods = {
  auth: "auth",
  cancel: "cancel",
  menuStatus: "menu.status",
  menuStartVanilla: "menu.start_vanilla",
  judge: "bench.judge",
  screen: "bench.screen",
  command: "bench.command",
  terminal: "bench.terminal",
  input: "bench.input",
  shell: "bench.shell",
  tutorial: "bench.tutorial",
  mail: "bench.mail",
  reply: "bench.reply",
  hub: "bench.hub",
  capture: "bench.capture",
} as const;

export const PLAYER_BRIDGE_METHODS: readonly string[] = [
  "bench.screen",
  "bench.command",
  "bench.terminal",
  "bench.input",
  "bench.shell",
  "bench.tutorial",
  "bench.mail",
  "bench.reply",
  "bench.hub",
  "bench.capture",
];

export const CONTROL_BRIDGE_METHODS: readonly string[] = [
  "menu.status",
  "menu.start_vanilla",
  "bench.judge",
];

export type BridgeRole = "player" | "control";

export interface TerminalChunk {
  /** New or changed lines since cursor (oldest -> newest); tail lines after a reset. */
  lines: string[];
  /** Monotonic sequence of the last included row (or current latest seq when lines is empty). */
  nextSeq: number;
  clearEpoch: number;
  /** True when terminal history was cleared since the requested cursor. */
  cleared?: boolean;
  /** Number of newer rows omitted by the row cap. */
  dropped?: number;
}

export interface PlayerScreenView {
  connectedIP: string | null;
  connectedName: string | null;
  thisComputerIP: string | null;
  cwd: string | null;
  prompt: string;
  awaitingInput: boolean;
  inputLocked: boolean;
  terminalVisible: boolean;
  booting: boolean;
  inputEnabled: boolean;
  canRunContent: boolean;
  ending: boolean;
  ramFree: number | null;
  ramTotal: number | null;
  trace: { active: boolean; remaining?: number } | null;
  shells: {
    count: number;
    ips: string[];
    entries: Array<{
      pid: number;
      hostIP: string | null;
      state: number | null;
      targetIP: string | null;
    }>;
  };
  tutorialPresent: boolean;
  tutorialCompleteFlag: boolean;
  proxy: {
    hasProxy: true;
    proxyActive: boolean;
    overloadTicks: number | null;
  } | null;
  network: Array<{ name: string; ip: string; connected: boolean }>;
  processes: {
    count: number;
    ramFree: number | null;
    ramTotal: number | null;
    exes: Array<{
      pid: number;
      name: string | null;
      type: string;
      ramCost: number | null;
      targetIP?: string | null;
    }>;
  };
  tutorial?: {
    text: string;
    canContinue: boolean;
    canHint: boolean;
    hint?: string | null;
    uiVisible?: boolean;
  };
  terminal: {
    lines: string[];
    total: number;
    seq: number;
    clearEpoch: number;
  };
}

export type CommandStatus =
  | "completed"
  | "running"
  | "awaiting_input"
  | "rejected";

export interface CommandView extends PlayerScreenView {
  ok: boolean;
  cmd: string;
  status: CommandStatus;
  partial: boolean;
  reason?: string;
  lines: string[];
  nextSeq: number;
  cleared?: boolean;
  dropped?: number;
}

export interface InputView extends PlayerScreenView {
  ok: boolean;
  consumed: number;
  fields: number;
  reason?: string;
  message?: string;
  lines: string[];
  nextSeq: number;
  cleared?: boolean;
}

export interface ActionView extends PlayerScreenView {
  ok: boolean;
  reason?: string;
  message?: string;
  lines: string[];
  nextSeq: number;
  cleared?: boolean;
}

export interface MailListItem {
  id: string;
  subject: string;
  sender: string;
  unread: boolean;
}

export type MailAttachment =
  | { type: "link"; label: string; ip: string }
  | {
      type: "account";
      label: string;
      ip: string;
      username: string;
      password: string;
    }
  | { type: "note"; title: string; text: string }
  | { type: "other"; raw: string };

export interface MailReadResult {
  ok: true;
  id: string;
  subject: string;
  sender: string;
  body: string;
  attachments: MailAttachment[];
  offset: number;
  totalChars: number;
  nextOffset?: number;
  truncated: boolean;
}

export interface ReplyResult {
  ok: boolean;
  completed: boolean;
  id: string;
  subject: string;
  sender: string;
  reason?: string;
  message?: string;
}

export interface HubMissionRow {
  id: string;
  title: string;
  kind?: "contract" | "article";
  canAccept?: boolean;
}

export interface HubListResult {
  ip: string | null;
  hubs: Array<{
    daemon: string;
    name: string | null;
    group?: string | null;
    missions: HubMissionRow[];
  }>;
}

export interface HubReadResult {
  id: string;
  title: string;
  body: string;
  kind: "contract" | "article";
  canAccept: boolean;
  totalChars: number;
  nextOffset?: number;
}

export interface JudgeResult {
  completed: boolean;
  victory: boolean;
  endingActive: boolean;
  gameOver: boolean;
  gameOverReason?: GameOverReason;
  milestones: MilestoneState;
  gameTimeMs: number;
  victoryGameTimeMs?: number;
  gameOverGameTimeMs?: number;
  saveRoot: string;
}

export function allowedForRole(role: BridgeRole, method: string): boolean {
  if (method === BridgeMethods.auth || method === BridgeMethods.cancel) return true;
  if (PLAYER_BRIDGE_METHODS.includes(method)) return true;
  return role === "control" && CONTROL_BRIDGE_METHODS.includes(method);
}
