import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { ROOT, type BenchConfig } from "../config.js";
import { BENCHMARK_GOAL } from "./benchmark.js";
import { BRIDGE_PROTOCOL_VERSION } from "../game/protocol.js";

function normalizeText(s: string): string {
  return s.replace(/\r\n/g, "\n");
}

async function readTextIfExists(file: string): Promise<string> {
  try {
    return normalizeText(await readFile(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
}

async function collectFiles(
  dir: string,
  predicate: (rel: string) => boolean,
): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string, rel: string) => {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const childAbs = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(childAbs, childRel);
      else if (entry.isFile() && predicate(childRel)) out.push(childRel);
    }
  };
  await walk(dir, "");
  return out.sort((a, b) => a.localeCompare(b));
}

/**
 * Full benchmark specification fingerprint. Unlike the old adapter-only hash
 * this covers C# bridge code, offline patch script, system prompts/cheatsheets,
 * tool schemas/descriptions, command policy, player/observation logic and all
 * run-spec parameters that change action/observation semantics.
 */
export async function computeHarnessSpecHash(
  config: Pick<
    BenchConfig,
    | "knowledge"
    | "observation"
    | "skipIntro"
    | "contextWindow"
    | "maxOutputTokens"
    | "gameWindowWidth"
    | "gameWindowHeight"
    | "gameFullscreen"
  >,
): Promise<string> {
  const hash = createHash("sha256");
  const bridgeDir = path.join(ROOT, "bridge");
  for (const name of await collectFiles(bridgeDir, (rel) =>
    rel.endsWith(".cs"),
  )) {
    hash.update("file:bridge/" + name + "\0");
    hash.update(await readTextIfExists(path.join(bridgeDir, name)));
  }
  for (const rel of [
    "scripts/patch-game.ps1",
    "src/pi/jail.ts",
    "src/core/safety.ts",
    "src/game/player.ts",
    "src/game/session.ts",
    "src/game/protocol.ts",
    "extension/hacknet-player.ts",
  ]) {
    hash.update("file:" + rel + "\0");
    hash.update(await readTextIfExists(path.join(ROOT, rel)));
  }
  const spec = {
    goal: BENCHMARK_GOAL,
    protocol: BRIDGE_PROTOCOL_VERSION,
    knowledge: config.knowledge,
    observation: config.observation,
    skipIntro: !!config.skipIntro,
    contextWindow: config.contextWindow,
    maxOutputTokens: config.maxOutputTokens,
    gameWindow: {
      width: config.gameWindowWidth,
      height: config.gameWindowHeight,
      fullscreen: config.gameFullscreen,
    },
  };
  hash.update("\0spec:" + JSON.stringify(spec));
  return hash.digest("hex");
}

/** Deterministic hash of mission XML, scripts and text content that affects gameplay. */
export async function computeContentManifestHash(
  gameRoot: string,
): Promise<string> {
  const hash = createHash("sha256");
  const contentDir = path.join(gameRoot, "Content");
  const files = await collectFiles(
    contentDir,
    (rel) =>
      /^Missions\//i.test(rel) ||
      /^HackerScripts\//i.test(rel) ||
      /\.(xml|txt|json|cfg)$/i.test(rel),
  );
  for (const rel of files) {
    hash.update(rel + "\0");
    hash.update(await readFile(path.join(contentDir, rel)));
  }
  return hash.digest("hex");
}

/** List all plugin DLLs (relative POSIX paths) currently present under BepInEx/plugins. */
export async function listPluginDlls(
  gameRoot: string,
): Promise<string[]> {
  return collectFiles(
    path.join(gameRoot, "BepInEx", "plugins"),
    (rel) => rel.toLowerCase().endsWith(".dll"),
  );
}

