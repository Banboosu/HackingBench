import {
  cp,
  mkdir,
  readdir,
  readFile,
  writeFile,
  rename,
  lstat,
  statfs,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { unzipSync } from "fflate";
import {
  ROOT,
  RUNTIME,
  gameWindow,
  writeJson,
  type BenchConfig,
} from "../config.js";
import { exists, inspect } from "../environment.js";
import { assertNoLinks, childEnvironment, within } from "../core/safety.js";
import { command } from "../core/process.js";
import {
  acquireGameMutex,
  type GameMutex,
} from "../core/ownership.js";
import {
  computeContentManifestHash,
  listPluginDlls,
} from "../core/spec.js";
import {
  BRIDGE_PLUGIN_NAME,
  binaryFingerprints,
  pluginFingerprints,
  sha256Bytes,
  sha256File,
  verifyBinaries,
  verifyPluginAllowlist,
} from "./integrity.js";
import { ensureGameWindow } from "./display.js";

export const INSTALL_MARKER_FILE = ".hackingbench-install.json";
export const INSTALL_MARKER_VERSION = 3;
export const OFFLINE_PATCH_VERSION = 3;

const ASSETS = {
  pathfinder: {
    name: "Pathfinder-5.3.4.zip",
    url: "https://github.com/Arkhist/Hacknet-Pathfinder/releases/download/v5.3.4/Pathfinder.Release.zip",
    sha: "245b3ff727ccb1a97c3857106310316e84e973bb9d9b154f3e834a5ca05aaf71",
    max: 5_000_000,
  },
  compiler: {
    name: "roslyn-4.8.0.zip",
    url: "https://api.nuget.org/v3-flatcontainer/microsoft.net.compilers.toolset/4.8.0/microsoft.net.compilers.toolset.4.8.0.nupkg",
    sha: "37333f4f1e2ce55e621355d6da651dc23d4cb5f94a8f76b9478816e87f110ad9",
    max: 40_000_000,
  },
};

export interface PrepareGameOptions {
  externalGameLock?: boolean;
}

let prepareInProgress = false;

export function zipDestination(root: string, name: string): string {
  if (
    !name ||
    name.includes("\\") ||
    name.includes(":") ||
    name.startsWith("/") ||
    name.split("/").includes("..")
  )
    throw new Error("Unsafe archive path.");
  const dest = path.resolve(root, name);
  if (!within(root, dest)) throw new Error("Archive path escapes destination.");
  return dest;
}

async function asset(
  spec: typeof ASSETS.pathfinder,
  log: (s: string) => void,
): Promise<Uint8Array> {
  const file = path.join(RUNTIME, "downloads", spec.name);
  await assertNoLinks(RUNTIME, file);
  let bytes: Buffer;
  if (await exists(file)) bytes = await readFile(file);
  else {
    log(`Downloading ${spec.name} (pinned, SHA-256 verified)…`);
    const response = await fetch(spec.url, {
      signal: AbortSignal.timeout(120000),
    });
    if (!response.ok)
      throw new Error(`Download failed: HTTP ${response.status}`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body!) {
      size += chunk.length;
      if (size > spec.max)
        throw new Error("Download exceeds expected size limit.");
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks);
  }
  if (sha256Bytes(bytes) !== spec.sha)
    throw new Error(
      `Checksum mismatch: ${spec.name}. Remove the cached file and retry.`,
    );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, bytes);
  return bytes;
}

async function extract(bytes: Uint8Array, root: string): Promise<void> {
  const entries = unzipSync(bytes);
  let total = 0;
  for (const [name, data] of Object.entries(entries)) {
    total += data.length;
    if (total > 250_000_000)
      throw new Error("Archive expanded size exceeds limit.");
    const dest = zipDestination(root, name);
    await assertNoLinks(RUNTIME, dest);
    if (name.endsWith("/")) await mkdir(dest, { recursive: true });
    else {
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, data);
    }
  }
}

async function regularCopy(source: string, dest: string): Promise<void> {
  const excluded: Record<string, true> = {
    bepinex: true,
    accounts: true,
    reports: true,
    extensions: true,
    "steam_appid.txt": true,
    "debug.log": true,
    "crashlog.txt": true,
    [INSTALL_MARKER_FILE.toLowerCase()]: true,
  };
  await cp(source, dest, {
    recursive: true,
    filter: async (src) => {
      if ((await lstat(src)).isSymbolicLink())
        throw new Error(`Refusing game source link: ${src}`);
      // Never import save accounts, extensions, BepInEx, plugins or Steam identifiers.
      return !excluded[path.basename(src).toLowerCase()];
    },
  });
}

export async function adapterFingerprint(): Promise<string> {
  const hashParts: string[] = [];
  const dir = path.join(ROOT, "bridge");
  const names = (await readdir(dir))
    .filter((n) => n.endsWith(".cs"))
    .sort();
  for (const name of names) {
    hashParts.push(
      `file:bridge/${name}\0` +
        (await readFile(path.join(dir, name), "utf8")).replace(/\r\n/g, "\n"),
    );
  }
  return sha256Bytes(hashParts.join("\0"));
}

export async function computePatchFingerprint(): Promise<string> {
  const text = await readFile(
    path.join(ROOT, "scripts", "patch-game.ps1"),
    "utf8",
  );
  return sha256Bytes(text.replace(/\r\n/g, "\n"));
}

function bridgeDllPath(gameRoot: string): string {
  return path.join(gameRoot, "BepInEx", "plugins", BRIDGE_PLUGIN_NAME);
}

export async function buildBridge(
  gameRoot: string,
  log: (s: string) => void,
): Promise<void> {
  await assertNoLinks(RUNTIME, gameRoot);
  const compiler = path.join(RUNTIME, "tools", "roslyn-4.8.0");
  if (!(await exists(path.join(compiler, "tasks", "net472", "csc.exe"))))
    await extract(await asset(ASSETS.compiler, log), compiler);

  log("Compiling standalone HackingBench C# bridge (bridge/*.cs only)…");
  const own = path.join(ROOT, "bridge");
  const sources = (await readdir(own))
    .filter((f) => f.endsWith(".cs"))
    .sort()
    .map((f) => path.join(own, f));

  const core = path.join(gameRoot, "BepInEx", "core");
  const refs = [
    "0Harmony.dll",
    "BepInEx.Core.dll",
    "BepInEx.Hacknet.dll",
    "Mono.Cecil.dll",
  ].map((f) => path.join(core, f));
  refs.push(
    path.join(gameRoot, "BepInEx", "plugins", "PathfinderAPI.dll"),
    path.join(gameRoot, "Hacknet.exe"),
    path.join(gameRoot, "FNA.dll"),
  );

  const dll = bridgeDllPath(gameRoot);
  // Build temp output outside BepInEx/plugins (and ending in .dll) so the
  // plugin allowlist never sees an in-progress build artifact.
  const tmpDll = path.join(RUNTIME, `build-${randomUUID()}.dll`);
  const rsp = path.join(RUNTIME, `build-${randomUUID()}.rsp`);
  const args = [
    "/nologo",
    "/utf8output",
    "/target:library",
    "/platform:x86",
    "/langversion:11",
    "/unsafe",
    "/nowarn:8500,1701,1702",
    "/out:" + tmpDll,
    "/r:System.dll",
    "/r:System.Core.dll",
    "/r:System.Web.Extensions.dll",
    ...refs.map((f) => "/r:" + f),
    ...sources,
  ];

  try {
    await writeFile(rsp, args.map((a) => '"' + a + '"').join("\n"));
    await command(
      path.join(compiler, "tasks", "net472", "csc.exe"),
      ["@" + rsp],
      { cwd: gameRoot, env: childEnvironment(), timeout: 120000 },
    );
    await rename(tmpDll, dll);
  } finally {
    await rm(rsp, { force: true }).catch(() => {});
    await rm(tmpDll, { force: true }).catch(() => {});
  }
}

export function shouldRestageGame(
  marker: unknown,
  config: { gameSource?: string },
  currentPatchHash: string,
): boolean {
  if (typeof marker !== "object" || marker === null || Array.isArray(marker))
    return true;
  const m = marker as Record<string, unknown>;
  if (
    m.version !== INSTALL_MARKER_VERSION ||
    m.offlinePatchVersion !== OFFLINE_PATCH_VERSION ||
    m.steamDisabled !== true
  )
    return true;
  if (
    typeof currentPatchHash !== "string" ||
    currentPatchHash.length === 0 ||
    m.patchFingerprint !== currentPatchHash
  )
    return true;
  if (typeof m.source !== "string" || m.source.length === 0)
    return true;
  const requestedSource = config.gameSource?.trim();
  if (
    requestedSource &&
    path.resolve(requestedSource) !== path.resolve(m.source)
  )
    return true;
  if (
    typeof m.contentManifestHash !== "string" ||
    m.contentManifestHash.length === 0
  )
    return true;
  if (
    !Array.isArray(m.pluginDlls) ||
    !m.pluginDlls.every((x) => typeof x === "string")
  )
    return true;
  if (
    typeof m.pluginFingerprints !== "object" ||
    m.pluginFingerprints === null ||
    Array.isArray(m.pluginFingerprints) ||
    typeof m.binaryFingerprints !== "object" ||
    m.binaryFingerprints === null ||
    Array.isArray(m.binaryFingerprints)
  )
    return true;
  if (
    typeof m.gameSha256 !== "string" ||
    m.gameSha256.length === 0 ||
    typeof m.bridgeSha256 !== "string" ||
    m.bridgeSha256.length === 0 ||
    typeof m.adapterFingerprint !== "string" ||
    m.adapterFingerprint.length === 0
  )
    return true;
  return false;
}

async function createInstallMarker(
  stage: string,
  source: string,
): Promise<Record<string, unknown>> {
  const bridgeFile = bridgeDllPath(stage);
  return {
    version: INSTALL_MARKER_VERSION,
    offlinePatchVersion: OFFLINE_PATCH_VERSION,
    steamDisabled: true,
    saveRoot: "HACKINGBENCH_DOCUMENTS",
    pathfinder: "5.3.4",
    source,
    installedAt: new Date().toISOString(),
    contentManifestHash: await computeContentManifestHash(stage),
    pluginDlls: (await listPluginDlls(stage)).sort(),
    pluginFingerprints: await pluginFingerprints(stage),
    patchFingerprint: await computePatchFingerprint(),
    adapterFingerprint: await adapterFingerprint(),
    binaryFingerprints: await binaryFingerprints(stage),
    gameSha256: await sha256File(path.join(stage, "Hacknet.exe")),
    bridgeSha256: await sha256File(bridgeFile),
  };
}

async function restageFromSource(
  source: string,
  game: string,
  stage: string,
  config: BenchConfig,
  log: (s: string) => void,
): Promise<void> {
  if (await exists(stage)) {
    log("Removing stale runtime/game.staging from an interrupted setup…");
    await rm(stage, { recursive: true, force: true });
  }

  log(
    "Copying Steam installation into runtime/game.staging (source remains untouched)…",
  );
  const free = await statfs(RUNTIME);
  if (free.bavail * free.bsize < 1_500_000_000)
    throw new Error("Setup requires at least 1.5 GB free space.");
  await regularCopy(source, stage);

  log("Installing Pathfinder 5.3.4 + bundled BepInEx into the copy…");
  await extract(await asset(ASSETS.pathfinder, log), stage);
  await command(path.join(stage, "PathfinderPatcher.exe"), [], {
    cwd: stage,
    env: childEnvironment(),
    timeout: 120000,
  });
  if (!(await exists(path.join(stage, "HacknetPathfinder.exe"))))
    throw new Error("Pathfinder patcher did not produce a game executable.");
  await rename(
    path.join(stage, "Hacknet.exe"),
    path.join(stage, "HacknetOriginal.exe"),
  );
  await rename(
    path.join(stage, "HacknetPathfinder.exe"),
    path.join(stage, "Hacknet.exe"),
  );
  await rm(path.join(stage, "BepInEx", "plugins", "PathfinderUpdater.dll"), {
    force: true,
  });

  log(
    "Applying offline save isolation v3 and disabling Steam/cloud in the project copy…",
  );
  await command(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(ROOT, "scripts", "patch-game.ps1"),
      "-GameDirectory",
      stage,
    ],
    { cwd: ROOT, env: childEnvironment(), timeout: 120000 },
  );
  await ensureGameWindow(stage, gameWindow(config));
  await buildBridge(stage, log);
  await writeJson(
    path.join(stage, INSTALL_MARKER_FILE),
    await createInstallMarker(stage, source),
  );

  // Atomic-style directory swap while holding the game mutex (no live game process).
  const retired = path.join(RUNTIME, `game.retired-${randomUUID()}`);
  let movedOld = false;
  if (await exists(game)) {
    await rename(game, retired);
    movedOld = true;
  }
  try {
    await rename(stage, game);
  } catch (e) {
    if (movedOld && !(await exists(game)))
      await rename(retired, game).catch(() => {});
    throw e;
  }
  if (movedOld)
    void rm(retired, { recursive: true, force: true }).catch(() => {});
}

export async function prepareGame(
  config: BenchConfig,
  log: (s: string) => void,
  options?: PrepareGameOptions,
): Promise<void> {
  if (prepareInProgress)
    throw new Error("Another prepareGame call is already running in this process.");
  prepareInProgress = true;

  let mutex: GameMutex | undefined;
  try {
    if (!options?.externalGameLock)
      mutex = await acquireGameMutex({ timeoutMs: 0 });

    const environment = await inspect(config);
    if (environment.problems.length)
      throw new Error(environment.problems.join("\n"));
    await mkdir(RUNTIME, { recursive: true });
    await assertNoLinks(RUNTIME, RUNTIME);

    const game = path.join(RUNTIME, "game");
    const stage = path.join(RUNTIME, "game.staging");
    await assertNoLinks(RUNTIME, game);
    await assertNoLinks(RUNTIME, stage);

    const source = environment.gameSource
      ? path.resolve(environment.gameSource)
      : "";
    if (!source || !(await exists(path.join(source, "Hacknet.exe"))))
      throw new Error("Game source Hacknet.exe not found; set gameSource first.");
    if (within(RUNTIME, source) || within(source, ROOT))
      throw new Error(
        "Game source must be outside the project, and must not contain the project.",
      );

    const patchHash = await computePatchFingerprint();
    const sourceHash = await adapterFingerprint();

    if (await exists(game)) {
      const markerFile = path.join(game, INSTALL_MARKER_FILE);
      let marker: Record<string, unknown> | undefined;
      try {
        const parsed = JSON.parse(await readFile(markerFile, "utf8")) as unknown;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
          marker = parsed as Record<string, unknown>;
      } catch {
        marker = undefined;
      }

      const sourceMismatch =
        marker !== undefined &&
        (typeof marker.source !== "string" ||
          path.resolve(marker.source) !== source);

      if (
        marker &&
        !sourceMismatch &&
        !shouldRestageGame(marker, config, patchHash)
      ) {
        let verifyError: string | undefined;
        try {
          await verifyBinaries(game, marker.binaryFingerprints);
          await verifyPluginAllowlist(
            game,
            marker.pluginDlls,
            marker.pluginFingerprints,
          );
          if ((await computeContentManifestHash(game)) !== marker.contentManifestHash)
            throw new Error("Content manifest hash mismatch.");
        } catch (e) {
          verifyError = e instanceof Error ? e.message : String(e);
        }

        if (!verifyError) {
          // Rebuildable adapter check: rebuild bridge DLL if missing/corrupt or source changed.
          const bridgeFile = bridgeDllPath(game);
          const currentBridgeHash = (await exists(bridgeFile))
            ? await sha256File(bridgeFile)
            : "";
          if (
            currentBridgeHash !== marker.bridgeSha256 ||
            marker.adapterFingerprint !== sourceHash
          ) {
            await buildBridge(game, log);
            marker.bridgeSha256 = await sha256File(bridgeFile);
            marker.adapterFingerprint = sourceHash;
          }
          marker.gameSha256 = await sha256File(path.join(game, "Hacknet.exe"));
          await ensureGameWindow(game, gameWindow(config));
          await writeJson(markerFile, marker);
          log("Existing project game copy verified and ready.");
          return;
        }
        log(`Prepared game verification failed (${verifyError}); self-healing restage from verified source…`);
      } else {
        log(
          "Existing runtime/game marker is missing, outdated or mismatched; self-healing restage from source…",
        );
      }
    }

    await restageFromSource(source, game, stage, config, log);
    log("Game copy prepared. No game has been launched yet.");
  } finally {
    prepareInProgress = false;
    if (mutex) {
      try {
        await mutex.release();
      } catch {
        /* kernel mutex handle cleanup fallback */
      }
    }
  }
}
