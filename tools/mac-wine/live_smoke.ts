/**
 * Live integration verification on bench-game running inside Mac Wine:
 *  Phase 1: save isolation, menu.start_vanilla, skipIntro tutorial kill -> tutorialDone + inbox, ACL, terminal history.
 *  Phase 2: runs the project's API-free campaignFixture(player) (real native gameplay through Entropy & Point Clicker).
 *
 * Usage (from project root):
 *   bun tools/mac-wine/live_smoke.ts <runDirHost> [--campaign]
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { Bridge } from "../../src/game/bridge.js";
import { Player } from "../../src/game/player.js";
import { validateCommand } from "../../src/core/safety.js";
import { campaignFixture } from "../../scripts/campaign-fixture.js";
import { decideSkipIntroBootAction } from "../../src/game/session.js";
import type { PlayerScreenView, JudgeResult } from "../../src/game/protocol.js";

const sessionInfoSchema = z.object({
  tcpUrl: z.string(),
  runDirWin: z.string(),
  playerToken: z.string().min(32),
  controlToken: z.string().min(32),
});

const menuStatusSchema = z.looseObject({
  phase: z.string().optional(),
  saveRoot: z.string().optional(),
  isolated: z.boolean().optional(),
  remoteStorage: z.boolean().optional(),
});

const runDirHost = path.resolve(process.argv[2] ?? "");
if (!runDirHost || runDirHost === path.resolve("")) throw new Error("Pass runDirHost as argv[2]");
const wantCampaign = process.argv.includes("--campaign");

const rawInfo = await readFile(path.join(runDirHost, "session-info.json"), "utf8");
const info = sessionInfoSchema.parse(JSON.parse(rawInfo));

async function connectControl(): Promise<Bridge> {
  const deadline = Date.now() + 120000;
  let lastErr = "";
  while (Date.now() < deadline) {
    const b = new Bridge(info.tcpUrl, info.controlToken, 10000, { role: "control" });
    try {
      await b.connect();
      return b;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
      b.close();
      await delay(1000);
    }
  }
  throw new Error("Control connect failed: " + lastErr);
}

const ctrl = await connectControl();

// Phase 1a: menu.status isolation check
let menuOk = false;
let lastMenuErr = "";
for (let i = 0; i < 120 && !menuOk; i++) {
  try {
    const raw = await ctrl.call("menu.status", { expectedRunDir: info.runDirWin }, undefined, 20000);
    const st = menuStatusSchema.parse(raw);
    console.log("menu.status:", JSON.stringify(st));
    const norm = (s: string) => s.replace(/\//g, "\\").toLowerCase();
    const prefix = norm(info.runDirWin).replace(/\\+$/, "") + "\\";
    assert.ok(st.isolated === true && !st.remoteStorage && !!st.saveRoot && norm(st.saveRoot).startsWith(prefix), "Save root isolation mismatch");
    menuOk = true;
  } catch (e) {
    lastMenuErr = e instanceof Error ? e.message : String(e);
    if (!lastMenuErr.includes("storage_not_initialized") && /Storage isolation check failed:|Save-root isolation mismatch/.test(lastMenuErr))
      throw new Error("Deterministic isolation failure: " + lastMenuErr);
    await delay(1000);
  }
}
assert.ok(menuOk, "menu.status never became ready: " + lastMenuErr);
console.log("COUPLING_1_PASS save root isolated and write probe passed.");

// ACL check on player token
const pBridge = new Bridge(info.tcpUrl, info.playerToken, 8000, { role: "player" });
await pBridge.connect();
for (const m of ["bench.judge", "menu.status", "menu.start_vanilla"]) {
  let rejected = false;
  try { await pBridge.call(m, {}); } catch (e) { rejected = (e instanceof Error ? e.message : String(e)).includes("403"); }
  assert.ok(rejected, `Player token must be forbidden from ${m}`);
}
let closeDenied = false;
try { await pBridge.call("bench.tutorial", { action: "close" }); }
catch (e) { closeDenied = (e instanceof Error ? e.message : String(e)).includes("403"); }
assert.ok(closeDenied, "Player token must be forbidden from bench.tutorial close.");
const player = new Player(pBridge);
console.log("ACL_PASS player token forbidden from judge/menu/tutorial-close; player uses playerToken.");

const username = "bench" + randomBytes(6).toString("hex");
const tStart = Date.now();
const sv = await ctrl.call("menu.start_vanilla", { username, expectedRunDir: info.runDirWin }, undefined, 120000);
console.log(`COUPLING_2_PASS menu.start_vanilla returned in ${Date.now() - tStart}ms:`, JSON.stringify(sv));

// Boot + skipIntro tutorial dismissal via shared pure decision (control-only native close).
const bootDeadline = Date.now() + 180000;
let lastKillAt = 0;
let booted = false;
let bootState = "";
while (Date.now() < bootDeadline) {
  const screen = await ctrl.call<PlayerScreenView>("bench.screen", {}, undefined, 15000);
  const judge = await ctrl.call<JudgeResult>("bench.judge", {}, undefined, 15000);
  const tutExe = screen.processes.exes.find((x) => x.type === "AdvancedTutorial");
  bootState = `booting=${screen.booting} inputEnabled=${screen.inputEnabled} tutPresent=${screen.tutorialPresent} tutFlag=${screen.tutorialCompleteFlag} tutPid=${tutExe?.pid} tutDone=${judge.milestones.tutorialDone} gameOver=${judge.gameOver} gameTimeMs=${judge.gameTimeMs}`;
  if (judge.gameOver) throw new Error("Judge reported gameOver during initial boot (false-positive crash bug!): " + JSON.stringify(judge));
  const decision = decideSkipIntroBootAction(screen);
  if (decision.kind === "done" && judge.milestones.tutorialDone) {
    booted = true;
    break;
  }
  const now = Date.now();
  if (decision.kind === "close_tutorial" && now - lastKillAt >= 2000) {
    await ctrl.call("bench.tutorial", { action: "close" }, undefined, 10000);
    lastKillAt = now;
  }
  await delay(1500);
}
assert.ok(booted, "Boot did not complete: " + bootState);

// Inbox + initial terminal checks
const inbox = await player.mail("list");
assert.ok("mails" in inbox && inbox.mails.length > 0, "Expected first campaign mail after tutorial dismissal.");
console.log("COUPLING_3_PASS tutorialDone=true with campaign inbox non-empty, no false gameOver.");

assert.throws(() => validateCommand("mcp exec"));
assert.equal(validateCommand("cd .."), "cd ..");
await player.cmd("help");
for (let i = 0; i < 3; i++) {
  const listing = await player.cmd("ls");
  assert.notEqual(listing.status, "rejected");
  assert.equal(listing.partial, false);
  assert.ok(listing.lines.some((l) => l.includes(":bin")), "Expected :bin listing lines.");
}
console.log("TERMINAL_OK repeated ls after history threshold + help passed.");

// Verify screenshot capture returns non-empty PNG bytes
const shot = await player.capture();
const pngBuf = Buffer.from(shot.data, "base64");
assert.ok(pngBuf.length > 4096 && pngBuf[0] === 0x89 && pngBuf[1] === 0x50, "Expected real non-empty PNG screenshot.");
await writeFile(path.join(runDirHost, "bench-capture-smoke.png"), pngBuf);
console.log(`SCREENSHOT_OK captured ${pngBuf.length} byte PNG to bench-capture-smoke.png`);

await writeFile(path.join(runDirHost, "phase1-pass.json"), JSON.stringify({ ok: true, username, at: new Date().toISOString() }, null, 2));

if (wantCampaign) {
  console.log("Starting campaignFixture(player)...");
  const tCamp = Date.now();
  await campaignFixture(player);
  const sec = ((Date.now() - tCamp) / 1000).toFixed(1);
  await writeFile(path.join(runDirHost, "campaign-pass.json"), JSON.stringify({ ok: true, seconds: Number(sec), at: new Date().toISOString() }, null, 2));
  console.log(`CAMPAIGN_FIXTURE_PASS in ${sec}s`);
}

ctrl.close();
pBridge.close();
console.log("LIVE_SMOKE_DONE");
