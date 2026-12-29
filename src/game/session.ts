import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { RUNTIME, writeJson } from "../config.js";
import {
  BLOCKED_COMMANDS,
  assertNoLinks,
  childEnvironment,
  within,
} from "../core/safety.js";
import { assignPidToProcessJob } from "../core/ownership.js";
import { terminate } from "../core/process.js";
import { Bridge } from "./bridge.js";
import {
  BRIDGE_PLUGIN_NAME,
  sha256File,
  verifyBinaries,
  verifyPluginAllowlist,
} from "./integrity.js";
import { adapterFingerprint, buildBridge } from "./setup.js";
import { ensureGameWindow, type GameWindow } from "./display.js";
import { exists } from "../environment.js";
import { MIN_BUN_VERSION, supportedBun } from "../core/runtime.js";

export interface BootScreenView {
  booting?: boolean;
  inputEnabled?: boolean;
  tutorialPresent?: boolean;
  tutorialCompleteFlag?: boolean;
  tutorial?: { canContinue?: boolean };
  processes?: { exes?: Array<{ pid?: number; type?: string }> };
}

export type SkipIntroBootDecision =
  | { kind: "done" }
  | { kind: "close_tutorial" }
  | { kind: "wait"; reason: string };

/**
 * Pure decision for the skipIntro boot loop (no IO):
 * Complete only when AdvancedTutorial is gone AND TutorialComplete flag is set AND
 * boot finished. Early tutorial steps hide/lock the terminal, so dismissal is issued
 * via the control-only native tutorial close path whenever an AdvancedTutorial process
 * is present (caller rate-limits close calls).
 */
export function decideSkipIntroBootAction(
  screen: BootScreenView,
): SkipIntroBootDecision {
  if (
    screen.tutorialPresent === false &&
    screen.tutorialCompleteFlag === true &&
    screen.booting !== true
  )
    return { kind: "done" };
  const tutorialExe = screen.processes?.exes?.find(
    (exe) => exe.type === "AdvancedTutorial",
  );
  if (tutorialExe?.pid !== undefined) return { kind: "close_tutorial" };
  if (screen.booting === true)
    return { kind: "wait", reason: "Waiting for OS boot before tutorial state settles." };
  if (screen.tutorialCompleteFlag !== true)
    return { kind: "wait", reason: "Waiting for TutorialComplete flag." };
  return { kind: "wait", reason: "Waiting for tutorial module cleanup." };
}

interface MenuStatusView {
  phase?: string;
  saveRoot?: string;
  isolated?: boolean;
  remoteStorage?: boolean;
}

export class GameSession extends EventEmitter {
  /** Control token (never given to the player model). */
  readonly token = randomBytes(32).toString("hex");
  /** Player token (distinct; handed to the jailed player process only). */
  readonly playerToken = randomBytes(32).toString("hex");
  readonly pipeName = `hnpf-bench-${randomUUID()}`;
  readonly pipe = `\\\\.\\pipe\\${this.pipeName}`;
  bridge?: Bridge;
  private child?: ChildProcess;
  private failure?: Error;
  private closing = false;
  private closePromise?: Promise<void>;

  get pid(): number | undefined {
    return this.child?.pid;
  }

  async start(
    runDir: string,
    window: GameWindow,
    signal?: AbortSignal,
    options: { skipIntro?: boolean } = {},
  ): Promise<unknown> {
    if (process.platform !== "win32" || !supportedBun())
      throw new Error(
        `Live game sessions require Windows-native Bun >=${MIN_BUN_VERSION}.`,
      );
    const root = path.join(RUNTIME, "game");
    await assertNoLinks(RUNTIME, root);
    await assertNoLinks(RUNTIME, runDir);
    const markerFile = path.join(root, ".hackingbench-install.json");
    const marker = JSON.parse(await readFile(markerFile, "utf8")) as Record<
      string,
      unknown
    >;
    if (
      marker.version !== 3 ||
      marker.offlinePatchVersion !== 3 ||
      marker.steamDisabled !== true
    )
      throw new Error("Game isolation marker is invalid or outdated (expected v3).");

    await verifyBinaries(root, marker.binaryFingerprints);
    await verifyPluginAllowlist(
      root,
      marker.pluginDlls,
      marker.pluginFingerprints,
    );

    // HnpfMcpBridge.dll is the rebuildable adapter: verify bridgeSha256 at launch
    // and rebuild automatically if missing/corrupt instead of bricking game.
    const bridgeDll = path.join(root, "BepInEx", "plugins", BRIDGE_PLUGIN_NAME);
    const currentBridgeHash = (await exists(bridgeDll))
      ? await sha256File(bridgeDll)
      : "";
    const adapterHash = await adapterFingerprint();
    if (
      !currentBridgeHash ||
      currentBridgeHash !== marker.bridgeSha256 ||
      marker.adapterFingerprint !== adapterHash
    ) {
      this.emit("diagnostic", "Rebuilding bridge adapter DLL at launch…\n");
      await buildBridge(root, (s) => this.emit("diagnostic", s + "\n"));
      marker.bridgeSha256 = await sha256File(bridgeDll);
      marker.adapterFingerprint = adapterHash;
      await writeJson(markerFile, marker);
      await verifyPluginAllowlist(
        root,
        marker.pluginDlls,
        marker.pluginFingerprints,
      );
    }

    await ensureGameWindow(root, window);
    const exe = path.join(root, "Hacknet.exe");
    const saves = path.join(runDir, "accounts") + path.sep;
    await mkdir(saves, { recursive: true });
    const documents = path.join(runDir, "documents");
    await mkdir(documents, { recursive: true });
    await rm(path.join(runDir, "game-over.json"), { force: true }).catch(
      () => {},
    );
    await rm(path.join(runDir, "victory.json"), { force: true }).catch(
      () => {},
    );

    const expectedRunDir = path.resolve(runDir);
    const cfgDir = path.join(root, "BepInEx", "config");
    await mkdir(cfgDir, { recursive: true });
    const cfgPath = path.join(cfgDir, "com.HnpfMcp.Bridge.cfg");
    const tmpCfg = path.join(cfgDir, `com.HnpfMcp.Bridge.${randomUUID()}.tmp.cfg`);
    const cfgText =
      `[Pipe]\n` +
      `Name = ${this.pipeName}\n` +
      `Token = ${this.playerToken}\n` +
      `ControlToken = ${this.token}\n` +
      `AutoToken = false\n\n` +
      `[Safety]\n` +
      `ReadOnly = false\n` +
      `AllowedCommands = \n` +
      `BlockedCommands = ${BLOCKED_COMMANDS.join(",")}\n`;
    try {
      await writeFile(tmpCfg, cfgText, { mode: 0o600 });
      await rename(tmpCfg, cfgPath);
    } finally {
      await rm(tmpCfg, { force: true }).catch(() => {});
    }

    signal?.throwIfAborted();
    this.child = spawn(exe, [], {
      cwd: root,
      env: childEnvironment({
        HACKINGBENCH_SAVE_DIR: saves,
        HACKINGBENCH_DOCUMENTS: documents,
        HACKINGBENCH_SKIP_INTRO: options.skipIntro ? "1" : "0",
        HACKINGBENCH_GAME_OVER_FILE: path.join(runDir, "game-over.json"),
        HACKINGBENCH_VICTORY_FILE: path.join(runDir, "victory.json"),
      }),
      shell: false,
      // This is the visible game GUI, not a background RPC/utility process.
      windowsHide: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    assignPidToProcessJob(this.child.pid);
    this.child.on("error", (e) => this.fault(e));
    this.child.on("exit", (code, childSignal) => {
      if (!this.closing)
        this.fault(
          new Error(
            `Benchmark game exited (code=${code}, signal=${childSignal}).`,
          ),
        );
    });
    const diagnostic = (b: Buffer) => {
      const text = b.toString();
      this.emit("diagnostic", text);
      if (/Error loading \[PathfinderAPI/.test(text))
        this.fault(
          new Error(
            "Pathfinder failed to initialize. Refusing a partially loaded game; inspect game logs.",
          ),
        );
    };
    this.child.stdout?.on("data", diagnostic);
    this.child.stderr?.on("data", diagnostic);

    try {
      // Boot bridge connection: fail FAST on deterministic isolation/auth errors.
      const bootDeadline = performance.now() + 60000;
      let lastError = "No bridge connection.";
      let connectedBridge: Bridge | undefined;
      while (performance.now() < bootDeadline) {
        signal?.throwIfAborted();
        if (this.failure) throw this.failure;
        const attempt = new Bridge(this.pipe, this.token, 2000, {
          role: "control",
        });
        try {
          await attempt.connect(signal);
          const status = await attempt.call<MenuStatusView>(
            "menu.status",
            { expectedRunDir },
            signal,
            10000,
          );
          if (
            status.isolated === false ||
            status.remoteStorage === true ||
            !status.saveRoot ||
            !within(expectedRunDir, status.saveRoot)
          )
            throw new Error(
              `Save-root isolation mismatch: bridge reported saveRoot=${String(status.saveRoot)} isolated=${String(status.isolated)}.`,
            );
          connectedBridge = attempt;
          break;
        } catch (e) {
          attempt.close();
          if (signal?.aborted) signal.throwIfAborted();
          const message = e instanceof Error ? e.message : String(e);
          if (
            !/storage_not_initialized/i.test(message) &&
            /Storage isolation check failed:|Save-root isolation mismatch|401|unauthorized|403|Forbidden/i.test(
              message,
            )
          )
            throw new Error(
              `Deterministic isolation/auth failure at game boot (not retrying): ${message}`,
            );
          lastError = message;
          await delay(400, undefined, { signal });
        }
      }
      if (!connectedBridge)
        throw new Error(
          `Game did not reach a safe main menu within 60 seconds: ${lastError}`,
        );
      this.bridge = connectedBridge;

      // Mutating request is sent exactly once; never retry account creation on ambiguous timeout.
      await this.bridge.call(
        "menu.start_vanilla",
        { username: "bench" + randomBytes(6).toString("hex"), expectedRunDir },
        signal,
        60000,
      );

      let lastDismissAt = 0;
      const loadDeadline = performance.now() + 60000;
      while (performance.now() < loadDeadline) {
        signal?.throwIfAborted();
        if (this.failure) throw this.failure;
        try {
          const screen = await this.bridge.call<BootScreenView>(
            "bench.screen",
            {},
            signal,
            8000,
          );
          if (!options.skipIntro) {
            // Real tutorial Continue button readiness, not early inputEnabled.
            if (
              screen.booting === false &&
              screen.inputEnabled === true &&
              screen.tutorial?.canContinue === true
            )
              return screen;
            lastError = "Waiting for opening tutorial to become ready.";
          } else {
            const decision = decideSkipIntroBootAction(screen);
            if (decision.kind === "done") return screen;
            const now = Date.now();
            if (
              decision.kind === "close_tutorial" &&
              now - lastDismissAt >= 2000
            ) {
              // Control-only native close: AdvancedTutorial.Killed() (first mail,
              // TutorialComplete flag, UI unlock) + removal from os.exes, matching
              // Programs.kill's non-terminal cleanup steps.
              await this.bridge.call(
                "bench.tutorial",
                { action: "close" },
                signal,
                10000,
              );
              lastDismissAt = now;
              lastError =
                "Dismissed tutorial natively; waiting for flag and module cleanup.";
            } else if (decision.kind === "wait") {
              lastError = decision.reason;
            } else {
              lastError = "Waiting for tutorial dismissal rate limit.";
            }
          }
        } catch (e) {
          if (signal?.aborted) signal.throwIfAborted();
          lastError = (e as Error).message;
        }
        await delay(500, undefined, { signal });
      }
      throw new Error(`Original campaign failed to load: ${lastError}`);
    } catch (e) {
      await this.close().catch(() => {});
      throw e;
    }
  }

  private fault(error: Error): void {
    if (!this.failure) {
      this.failure = error;
      this.emit("fault", error);
    }
  }

  async close(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.closeInner();
    return this.closePromise;
  }

  private async closeInner(): Promise<void> {
    this.closing = true;
    const bridge = this.bridge;
    this.bridge = undefined;
    const child = this.child;
    await Promise.all([
      Promise.resolve().then(() => bridge?.close()),
      child ? terminate(child) : Promise.resolve(),
    ]);
  }
}
