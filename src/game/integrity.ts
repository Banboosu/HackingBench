import { mkdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { RUNTIME } from "../config.js";
import { assertNoLinks } from "../core/safety.js";
import { listPluginDlls } from "../core/spec.js";

export const BRIDGE_PLUGIN_NAME = "HnpfMcpBridge.dll";
/** Bridge DLL path relative to BepInEx/plugins (listPluginDlls path convention). */
export const BRIDGE_PLUGIN_REL = "HnpfMcpBridge.dll";

/** Immutable game / Pathfinder / BepInEx / FNA binaries (bridge adapter is excluded). */
export const REQUIRED_BINARIES = [
  "Hacknet.exe",
  "BepInEx/core/BepInEx.Hacknet.dll",
  "BepInEx/core/BepInEx.Core.dll",
  "BepInEx/core/0Harmony.dll",
  "BepInEx/plugins/PathfinderAPI.dll",
  "FNA.dll",
] as const;

export function isBridgePluginDll(relPath: string): boolean {
  return (
    relPath.replace(/\\/g, "/").toLowerCase() ===
    BRIDGE_PLUGIN_REL.toLowerCase()
  );
}

export function sha256Bytes(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export async function sha256File(file: string): Promise<string> {
  return sha256Bytes(await readFile(file));
}

export async function binaryFingerprints(
  root: string,
): Promise<Record<string, string>> {
  await mkdir(RUNTIME, { recursive: true });
  const hashes: Record<string, string> = {};
  for (const name of REQUIRED_BINARIES) {
    const file = path.join(root, name);
    await assertNoLinks(RUNTIME, file);
    hashes[name] = await sha256File(file);
  }
  return hashes;
}

export async function verifyBinaries(
  root: string,
  expected: unknown,
): Promise<void> {
  if (typeof expected !== "object" || expected === null || Array.isArray(expected))
    throw new Error(
      "Prepared game is missing isolation fingerprints. Move runtime/game aside and run setup again.",
    );
  const record = expected as Record<string, unknown>;
  for (const name of REQUIRED_BINARIES)
    if (typeof record[name] !== "string")
      throw new Error(
        "Prepared game is missing isolation fingerprints. Run setup again.",
      );
  const current = await binaryFingerprints(root);
  for (const name of REQUIRED_BINARIES) {
    if (record[name] !== current[name])
      throw new Error(
        `Prepared binary changed: ${name}. Refusing launch; immutable game binaries must match setup.`,
      );
  }
}

/** SHA-256 map of non-bridge plugin DLLs keyed by listPluginDlls relative POSIX paths. */
export async function pluginFingerprints(
  root: string,
): Promise<Record<string, string>> {
  await mkdir(RUNTIME, { recursive: true });
  const rels = (await listPluginDlls(root)).filter(
    (rel) => !isBridgePluginDll(rel),
  );
  const hashes: Record<string, string> = {};
  for (const rel of rels) {
    const file = path.join(root, "BepInEx", "plugins", rel);
    await assertNoLinks(RUNTIME, file);
    hashes[rel] = await sha256File(file);
  }
  return hashes;
}

/**
 * Exact plugin DLL allowlist check under BepInEx/plugins plus per-DLL hash check
 * for non-bridge plugins (bridge DLL hash is checked against bridgeSha256 and
 * rebuilt on mismatch instead of bricking the game).
 */
export async function verifyPluginAllowlist(
  root: string,
  expectedPluginDlls: unknown,
  expectedPluginHashes?: unknown,
): Promise<void> {
  const current = await listPluginDlls(root);
  const expectedList = Array.isArray(expectedPluginDlls) &&
    expectedPluginDlls.every((x) => typeof x === "string")
    ? (expectedPluginDlls as string[])
    : undefined;
  const sortedExpected = expectedList ? [...expectedList].sort() : undefined;
  const sortedCurrent = [...current].sort();
  if (
    !sortedExpected ||
    sortedCurrent.length !== sortedExpected.length ||
    sortedCurrent.some((item, i) => item !== sortedExpected[i])
  )
    throw new Error(
      "Plugin allowlist mismatch: unexpected or missing plugin DLLs under BepInEx/plugins. Run setup.",
    );
  if (expectedPluginHashes === undefined) return;
  if (typeof expectedPluginHashes !== "object" || expectedPluginHashes === null || Array.isArray(expectedPluginHashes))
    throw new Error("Plugin fingerprints are missing or invalid. Run setup.");
  const hashes = expectedPluginHashes as Record<string, unknown>;
  for (const rel of current) {
    if (isBridgePluginDll(rel)) continue;
    const expectedHash = hashes[rel];
    if (typeof expectedHash !== "string")
      throw new Error(`Plugin binary changed: ${rel}. Missing allowlist hash.`);
    const file = path.join(root, "BepInEx", "plugins", rel);
    await assertNoLinks(RUNTIME, file);
    if ((await sha256File(file)) !== expectedHash)
      throw new Error(
        `Plugin binary changed: ${rel}. Refusing launch; run setup.`,
      );
  }
}
