/**
 * Adapters so HackingBench's real, unmodified RunController runs on macOS against
 * Hacknet (with Pathfinder + bridge v2) executing inside Wine/FEX.
 *
 * Only OS-bound seams are overridden via RunnerDependencies DI:
 *  - game session spawns launch_bench_game.py and talks to bridge v2 via `tcp://` relay;
 *  - `saveRoot` Windows Z:\... paths returned by bridge are translated to host POSIX paths
 *    so RunController's `within(folder, saveRoot)` check runs against real host paths;
 *  - game-over.json / victory.json written by bridge land in RunController's runDir.
 *
 * Everything else (testProvider preflight, createJail models.json/settings.json,
 * real pi 1.12.0 RPC child process, hacknet-player.ts extension, judge loop, recovery,
 * milestones and report records) is HackingBench's own production code.
 */
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ROOT, type BenchConfig } from "../../src/config.js";
import type { Environment } from "../../src/environment.js";
import { Bridge } from "../../src/game/bridge.js";
import { BLOCKED_COMMANDS } from "../../src/core/safety.js";
import type { GameWindow } from "../../src/game/display.js";
import type { JudgeResult, PlayerScreenView } from "../../src/game/protocol.js";
import type { RunnerDependencies, GameSessionLike, BridgeLike } from "../../src/runner.js";
import { decideSkipIntroBootAction } from "../../src/game/session.js";

/** Root of local Wine prefix, bench-game copy and run artifacts (gitignored runtime data). */
export const MAC_WINE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../runtime/mac-wine",
);
const BENCH_GAME = path.join(MAC_WINE, "bench-game");

const sessionInfoSchema = z.object({
  tcpUrl: z.string(),
  runDirWin: z.string(),
  controlToken: z.string().min(32),
  playerToken: z.string().min(32),
});

type SessionInfo = z.infer<typeof sessionInfoSchema>;

/** Wine path `Z:\home\user\...` maps to guest Linux `/home/user/...`, which is bound to MAC_WINE. */
export function wineToHostPath(value: string): string {
  if (!/^z:/i.test(value)) return value;
  const linux = value.slice(2).replace(/\\/g, "/");
  if (linux === "/home/user") return MAC_WINE;
  if (linux.startsWith("/home/user/")) return path.join(MAC_WINE, linux.slice("/home/user/".length));
  return linux;
}

interface MenuStatusLike {
  phase?: string;
  saveRoot?: string;
  isolated?: boolean;
  remoteStorage?: boolean;
}

class MacWineGameSession extends EventEmitter implements GameSessionLike {
  token = "";
  playerToken = "";
  pipe = "";
  pid: number | undefined;
  bridge?: BridgeLike;

  private proc?: ChildProcess;
  private rawBridge?: Bridge;
  private closing = false;
  private closePromise?: Promise<void>;
  private childExitError?: Error;
  private runDirHost = "";
  private timeoutSec: number;

  constructor(timeoutSec: number) {
    super();
    this.timeoutSec = timeoutSec;
  }

  async start(
    runDir: string,
    _window: GameWindow,
    signal?: AbortSignal,
    options?: { skipIntro?: boolean },
  ): Promise<unknown> {
    this.runDirHost = path.resolve(runDir);
    if (!this.runDirHost.startsWith(MAC_WINE + path.sep))
      throw new Error(`Mac-Wine runDir must be inside ${MAC_WINE}: ${this.runDirHost}`);
    await mkdir(this.runDirHost, { recursive: true });

    const skipIntro = options?.skipIntro ?? false;
    const proc = spawn("python3", [
      "-u",
      path.join(MAC_WINE, "tools/launch_bench_game.py"),
      "--run-dir", this.runDirHost,
      "--skip-intro", skipIntro ? "1" : "0",
      "--timeout", String(this.timeoutSec),
      "--blocked-commands", BLOCKED_COMMANDS.join(","),
    ], {
      cwd: MAC_WINE,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    this.proc = proc;
    this.pid = proc.pid;
    proc.stdout?.on("data", (b: Buffer) => this.emit("diagnostic", b.toString()));
    proc.stderr?.on("data", (b: Buffer) => this.emit("diagnostic", b.toString()));
    proc.on("error", (e) => {
      const err = e instanceof Error ? e : new Error(String(e));
      this.childExitError = err;
      if (!this.closing) this.emit("fault", err);
    });
    proc.on("exit", (code, sig) => {
      if (!this.closing) {
        const err = new Error(`Benchmark game exited (code=${code}, signal=${sig}).`);
        this.childExitError = err;
        this.emit("fault", err);
      }
    });

    signal?.addEventListener("abort", () => { void this.close(); }, { once: true });

    // Read session-info.json early so tokens/pipe are populated for redaction and jail.
    let info: SessionInfo | undefined;
    for (let i = 0; i < 100 && !info; i++) {
      signal?.throwIfAborted();
      if (this.childExitError) throw this.childExitError;
      try {
        info = sessionInfoSchema.parse(JSON.parse(await readFile(path.join(this.runDirHost, "session-info.json"), "utf8")));
      } catch { await delay(100); }
    }
    if (!info) throw new Error("launch_bench_game.py did not write session-info.json.");
    this.token = info.controlToken;
    this.playerToken = info.playerToken;
    this.pipe = info.tcpUrl;

    // Connect control bridge and verify StorageIsolation via menu.status.
    const ctrl = await this.connectAndVerifyMenu(info, signal);
    this.rawBridge = ctrl;
    this.bridge = {
      async call(method: string, params?: Record<string, unknown>, callSignal?: AbortSignal, timeoutMs?: number): Promise<JudgeResult> {
        const res = await ctrl.call<JudgeResult>(method, params ?? {}, callSignal, timeoutMs);
        if (res && typeof res === "object" && "saveRoot" in res && typeof res.saveRoot === "string") {
          return { ...res, saveRoot: wineToHostPath(res.saveRoot) };
        }
        return res;
      },
    };

    const username = "bench" + randomBytes(6).toString("hex");
    await ctrl.call("menu.start_vanilla", { username, expectedRunDir: info.runDirWin }, signal, 120000);
    this.emit("diagnostic", `[mac-wine] start_vanilla ok user=${username}\n`);

    // Boot loop mirroring GameSession.start (skipIntro uses control-only native close).
    const loadDeadline = Date.now() + 180000;
    let lastDismissAt = 0;
    let lastError = "Waiting for game OS to load.";
    while (Date.now() < loadDeadline) {
      signal?.throwIfAborted();
      if (this.childExitError) throw this.childExitError;
      try {
        const wineLog = await readFile(path.join(this.runDirHost, "logs/wine.log"), "utf8").catch(() => "");
        if (/Error loading \[PathfinderAPI/.test(wineLog))
          throw new Error("Pathfinder failed to initialize. Refusing a partially loaded game.");

        const screen = await ctrl.call<PlayerScreenView>("bench.screen", {}, signal, 15000);
        if (!skipIntro) {
          if (screen.booting === false && screen.inputEnabled === true && screen.tutorial?.canContinue === true)
            return screen;
          lastError = "Waiting for opening tutorial to become ready.";
        } else {
          const decision = decideSkipIntroBootAction(screen);
          if (decision.kind === "done") {
            this.emit("diagnostic", "[mac-wine] skipIntro tutorial closed, TutorialComplete=true, terminal ready.\n");
            return screen;
          }
          const now = Date.now();
          if (decision.kind === "close_tutorial" && now - lastDismissAt >= 2000) {
            await ctrl.call("bench.tutorial", { action: "close" }, signal, 10000);
            lastDismissAt = now;
            lastError = "Dismissed tutorial natively; waiting for TutorialComplete flag.";
          } else {
            lastError = decision.kind === "wait" ? decision.reason : "Waiting for tutorial dismissal rate limit.";
          }
        }
      } catch (e) {
        signal?.throwIfAborted();
        if (this.childExitError) throw this.childExitError;
        lastError = e instanceof Error ? e.message : String(e);
      }
      await delay(1000, undefined, { signal });
    }
    throw new Error(`Original campaign failed to load: ${lastError}`);
  }

  private async connectAndVerifyMenu(info: SessionInfo, signal?: AbortSignal): Promise<Bridge> {
    const deadline = Date.now() + 120000;
    let lastErr = "No bridge connection.";
    const norm = (s: string) => s.replace(/\//g, "\\").toLowerCase();
    const rootPrefix = norm(info.runDirWin).replace(/\\+$/, "") + "\\";
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      if (this.childExitError) throw this.childExitError;
      const attempt = new Bridge(info.tcpUrl, info.controlToken, 8000, { role: "control" });
      try {
        await attempt.connect(signal);
        const st = await attempt.call<MenuStatusLike>("menu.status", { expectedRunDir: info.runDirWin }, signal, 20000);
        if (!st.isolated || st.remoteStorage !== false || !st.saveRoot || !norm(st.saveRoot).startsWith(rootPrefix)) {
          throw new Error(`Save-root isolation mismatch: ${JSON.stringify(st)}`);
        }
        return attempt;
      } catch (e) {
        attempt.close();
        if (signal?.aborted) signal.throwIfAborted();
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("Save-root isolation mismatch") || msg.includes("401") || msg.includes("403")) throw e;
        lastErr = msg;
        await delay(1000, undefined, { signal });
      }
    }
    throw new Error(`Game did not reach a safe main menu within 120s: ${lastErr}`);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.closeInner();
    return this.closePromise;
  }

  private async closeInner(): Promise<void> {
    this.closing = true;
    try { this.rawBridge?.close(); } catch { /* already closed */ }
    this.rawBridge = undefined;
    const proc = this.proc;
    if (!proc || proc.exitCode !== null) return;
    const pid = proc.pid;
    const exited = Promise.withResolvers<void>();
    proc.once("exit", () => exited.resolve());
    try { if (pid) process.kill(-pid, "SIGTERM"); else proc.kill("SIGTERM"); } catch { try { proc.kill("SIGTERM"); } catch { /* gone */ } }
    setTimeout(() => {
      try { if (pid) process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
      exited.resolve();
    }, 10000);
    await exited.promise;
  }
}

export interface MacWineDepsOptions {
  gameTimeoutSec?: number;
  resultsFile?: string;
}

export function createMacWineRunnerDeps(options: MacWineDepsOptions = {}): Partial<RunnerDependencies> {
  const runtimeDir = path.join(MAC_WINE, "bench-runs", "rc-runtime");
  return {
    runtimeDir,
    resultsFile: options.resultsFile ?? path.join(MAC_WINE, "bench-runs", "rc-results.jsonl"),
    inspectFn: async (config: BenchConfig): Promise<Environment> => {
      void config;
      const pi = path.join(ROOT, "node_modules", ".bin", "pi");
      return {
        platform: `${process.platform} (host Bun; game inside Wine/FEX)`,
        runtime: `HackingBench macOS-host -> Wine/FEX game (${process.platform}, pi 1.12.0)`,
        pi,
        piVersion: "1.12.0",
        gameSource: BENCH_GAME,
        dlc: true,
        prepared: true,
        problems: [],
      };
    },
    prepareGameFn: async () => {
      const destDir = path.join(runtimeDir, "game");
      await mkdir(destDir, { recursive: true });
      await copyFile(path.join(BENCH_GAME, ".hackingbench-install.json"), path.join(destDir, ".hackingbench-install.json"));
    },
    acquireMutexFn: async () => ({ release() { /* single sequential orchestrator per process */ } }),
    createGameSession: () => new MacWineGameSession(options.gameTimeoutSec ?? 5400),
  };
}
