import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  INSTALL_MARKER_VERSION,
  OFFLINE_PATCH_VERSION,
  adapterFingerprint,
  computePatchFingerprint,
  shouldRestageGame,
  zipDestination,
} from "../src/game/setup.js";

function validMarker(): Record<string, unknown> {
  return {
    version: 3,
    offlinePatchVersion: 3,
    steamDisabled: true,
    patchFingerprint: "patch-sha",
    source: "/steam/Hacknet",
    contentManifestHash: "c".repeat(64),
    pluginDlls: ["PathfinderAPI.dll", "HnpfMcpBridge.dll"],
    pluginFingerprints: { "PathfinderAPI.dll": "p".repeat(64) },
    binaryFingerprints: { "Hacknet.exe": "h".repeat(64) },
    gameSha256: "h".repeat(64),
    bridgeSha256: "b".repeat(64),
    adapterFingerprint: "a".repeat(64),
  };
}

test("install marker constants are v3 and shouldRestageGame accepts a matching v3 marker", () => {
  assert.equal(INSTALL_MARKER_VERSION, 3);
  assert.equal(OFFLINE_PATCH_VERSION, 3);
  const marker = validMarker();
  assert.equal(shouldRestageGame(marker, {}, "patch-sha"), false);
  assert.equal(
    shouldRestageGame(marker, { gameSource: "/steam/Hacknet" }, "patch-sha"),
    false,
  );
});

test("shouldRestageGame restages on version, patch or source mismatches and missing fields", () => {
  assert.equal(shouldRestageGame(undefined, {}, "patch-sha"), true);
  assert.equal(shouldRestageGame(null, {}, "patch-sha"), true);
  assert.equal(shouldRestageGame("bad", {}, "patch-sha"), true);

  assert.equal(
    shouldRestageGame({ ...validMarker(), version: 2 }, {}, "patch-sha"),
    true,
  );
  assert.equal(
    shouldRestageGame(
      { ...validMarker(), offlinePatchVersion: 2 },
      {},
      "patch-sha",
    ),
    true,
  );
  assert.equal(
    shouldRestageGame(
      { ...validMarker(), steamDisabled: false },
      {},
      "patch-sha",
    ),
    true,
  );
  assert.equal(
    shouldRestageGame(validMarker(), {}, "different-patch-hash"),
    true,
  );
  assert.equal(
    shouldRestageGame(
      validMarker(),
      { gameSource: "/steam/OtherCopy" },
      "patch-sha",
    ),
    true,
  );

  for (const field of [
    "patchFingerprint",
    "source",
    "contentManifestHash",
    "pluginDlls",
    "pluginFingerprints",
    "binaryFingerprints",
    "gameSha256",
    "bridgeSha256",
    "adapterFingerprint",
  ]) {
    const broken = validMarker();
    delete broken[field];
    assert.equal(
      shouldRestageGame(broken, {}, "patch-sha"),
      true,
      `missing ${field} must trigger restage`,
    );
  }
});

test("zipDestination blocks traversal, backslashes, drive letters and absolute paths", () => {
  const root = path.resolve("/tmp/zip-root");
  assert.equal(
    zipDestination(root, "Content/Missions/tutorial.xml"),
    path.join(root, "Content/Missions/tutorial.xml"),
  );
  for (const name of [
    "../evil.xml",
    "Content/../../evil.xml",
    "/etc/passwd",
    "C:/Windows/win.ini",
    "C:\\evil",
    "\\\\server\\share\\x",
    "dir\\file.txt",
    "stream:ads",
    "a/./../../b",
    "",
  ])
    assert.throws(() => zipDestination(root, name), /Unsafe archive path/, name);
});

test("adapterFingerprint hashes bridge/*.cs deterministically and patchFingerprint is sha256", async () => {
  const a = await adapterFingerprint();
  const b = await adapterFingerprint();
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, b);
  const patch = await computePatchFingerprint();
  assert.match(patch, /^[0-9a-f]{64}$/);
});
