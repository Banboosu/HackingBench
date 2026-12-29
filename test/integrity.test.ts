import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { listPluginDlls } from "../src/core/spec.js";
import {
  REQUIRED_BINARIES,
  binaryFingerprints,
  pluginFingerprints,
  verifyBinaries,
  verifyPluginAllowlist,
} from "../src/game/integrity.js";
import { temporaryDirectory } from "./fixtures.js";

async function seedTree(root: string): Promise<void> {
  for (const name of REQUIRED_BINARIES) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), "fixture-" + name);
  }
  const bridgeDll = path.join(root, "BepInEx/plugins/HnpfMcpBridge.dll");
  await mkdir(path.dirname(bridgeDll), { recursive: true });
  await writeFile(bridgeDll, "bridge-adapter-v1");
  await writeFile(
    path.join(root, "BepInEx/plugins/ExtraPlugin.dll"),
    "extra-plugin",
  );
}

test("immutable binaries must match, while rebuildable bridge DLL is excluded", async () => {
  const root = await temporaryDirectory("integrity-");
  try {
    await seedTree(root);
    const hashes = await binaryFingerprints(root);
    assert.ok(!("BepInEx/plugins/HnpfMcpBridge.dll" in hashes));
    await verifyBinaries(root, hashes);

    // Bridge DLL is rebuildable: changing it alone does NOT trip immutable verifyBinaries.
    await writeFile(
      path.join(root, "BepInEx/plugins/HnpfMcpBridge.dll"),
      "rebuilt-bridge-bytes",
    );
    await verifyBinaries(root, hashes);

    // Every immutable binary is protected (PathfinderAPI, BepInEx core, FNA, game exe).
    await writeFile(
      path.join(root, "BepInEx/core/BepInEx.Hacknet.dll"),
      "unexpected modification",
    );
    await assert.rejects(
      () => verifyBinaries(root, hashes),
      /Prepared binary changed/,
    );
    await writeFile(
      path.join(root, "BepInEx/core/BepInEx.Hacknet.dll"),
      "fixture-BepInEx/core/BepInEx.Hacknet.dll",
    );
    await writeFile(path.join(root, "FNA.dll"), "patched FNA");
    await assert.rejects(
      () => verifyBinaries(root, hashes),
      /Prepared binary changed/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("exact plugin allowlist rejects added/missing DLLs and non-bridge hash changes", async () => {
  const root = await temporaryDirectory("plugin-allowlist-");
  try {
    await seedTree(root);
    const pluginDlls = await listPluginDlls(root);
    const hashes = await pluginFingerprints(root);
    assert.ok(!("HnpfMcpBridge.dll" in hashes));
    await verifyPluginAllowlist(root, pluginDlls, hashes);

    // Rebuilt bridge DLL changes bytes but keeps exact allowlist filename valid.
    await writeFile(
      path.join(root, "BepInEx/plugins/HnpfMcpBridge.dll"),
      "different-rebuild-bytes",
    );
    await verifyPluginAllowlist(root, pluginDlls, hashes);

    // Non-bridge plugin hash mismatch is rejected when hashes supplied.
    const tamperedHashes = { ...hashes, "ExtraPlugin.dll": "0".repeat(64) };
    await assert.rejects(
      () => verifyPluginAllowlist(root, pluginDlls, tamperedHashes),
      /Plugin binary changed/,
    );

    // Extra unexpected plugin DLL breaks exact allowlist set.
    await writeFile(
      path.join(root, "BepInEx/plugins/Unexpected.dll"),
      "evil",
    );
    await assert.rejects(
      () => verifyPluginAllowlist(root, pluginDlls, hashes),
      /Plugin allowlist mismatch/,
    );

    // Removing an expected plugin DLL also breaks exact set.
    await rm(path.join(root, "BepInEx/plugins/Unexpected.dll"));
    await rm(path.join(root, "BepInEx/plugins/ExtraPlugin.dll"));
    await assert.rejects(
      () => verifyPluginAllowlist(root, pluginDlls, hashes),
      /Plugin allowlist mismatch/,
    );

    // Missing allowlist array refused.
    await assert.rejects(
      () => verifyPluginAllowlist(root, undefined, hashes),
      /Plugin allowlist mismatch/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("old/missing isolation fingerprints are refused", async () => {
  await assert.rejects(
    () => verifyBinaries("unused", undefined),
    /missing isolation fingerprints/,
  );
  await assert.rejects(
    () => verifyBinaries("unused", { "Hacknet.exe": "abc" }),
    /missing isolation fingerprints/,
  );
});
