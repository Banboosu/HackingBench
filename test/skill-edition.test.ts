import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { RUNTIME } from "../src/config.js";

const SKILL_DIR = path.resolve("skills/hacknet-benchmark");
const PROCTOR = path.join(SKILL_DIR, "scripts", "proctor.py");
const PY = process.platform === "win32" ? "python" : "python3";

type Params = Record<string, unknown>;

const RpcFrameSchema = z.object({
  id: z.number().optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

function parseRpcLine(line: string) {
  const parsed = RpcFrameSchema.safeParse(JSON.parse(line));
  if (!parsed.success) return null;
  return {
    id: parsed.data.id ?? 0,
    method: parsed.data.method ?? "",
    params: (parsed.data.params ?? {}) as Params,
  };
}

function strParam(p: Params, key: string): string {
  const v = p[key];
  return typeof v === "string" ? v : "";
}

interface FakeCall {
  method: string;
  params: Params;
  role: string;
}

interface FakeState {
  phase: "menu" | "game";
  tutorialClosed: boolean;
  victory: boolean;
  gameOver: boolean;
  missionsFinished: number;
  rolesByToken: Record<string, "control" | "player">;
  controlToken: string;
  playerToken: string;
  calls: FakeCall[];
  runDir: string;
}

const ResultSchema = z.object({
  status: z.string(),
  stopReason: z.string().optional(),
  score: z.number(),
  inPassRateDenominator: z.boolean(),
  gameOverReason: z.string().optional(),
  giveUpReason: z.string().optional(),
  runner: z.string().optional(),
  wallMs: z.number(),
  gameTimeMs: z.number(),
  milestones: z.object({ tutorialDone: z.boolean(), missionsFinished: z.number(), victory: z.boolean() }),
});

async function startFakeBridge(stateOverride?: Partial<FakeState>) {
  const base = path.join(RUNTIME, `skill-test-${randomUUID().slice(0, 8)}`);
  const runDir = path.join(base, "game-run");
  await mkdir(runDir, { recursive: true });
  const state: FakeState = {
    phase: "menu",
    tutorialClosed: false,
    victory: false,
    gameOver: false,
    missionsFinished: 0,
    controlToken: "ctrl-" + randomUUID().replace(/-/g, ""),
    playerToken: "play-" + randomUUID().replace(/-/g, ""),
    rolesByToken: {},
    calls: [],
    runDir,
    ...stateOverride,
  };
  state.rolesByToken[state.controlToken] = "control";
  state.rolesByToken[state.playerToken] = "player";

  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setNoDelay(true);
    let buf = "";
    let role: string | null = null;
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer | string) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const req = parseRpcLine(line);
        if (!req) continue;
        const { id, method, params } = req;
        const send = (obj: Record<string, unknown>) => socket.write(JSON.stringify({ id, ...obj }) + "\n");
        if (role === null) {
          const tok = strParam(params, "token");
          if (method !== "auth" || !state.rolesByToken[tok]) {
            send({ error: { code: 401, message: "unauthorized" } });
            socket.end();
            return;
          }
          role = state.rolesByToken[tok];
          send({ result: { ok: true, authenticated: true, role, protocol: 2 } });
          return;
        }
        const action = strParam(params, "action");
        if (method === "cancel") { send({ result: { cancelled: true } }); continue; }
        if (method === "bench.judge" || method.startsWith("menu.") || (method === "bench.tutorial" && action === "close")) {
          if (role !== "control") {
            state.calls.push({ method, params, role });
            send({ error: { code: 403, message: "Forbidden for role " + role } });
            return;
          }
        }
        state.calls.push({ method, params, role });

        const screen = () => ({
          connectedIP: "10.0.0.1", connectedName: "local", thisComputerIP: "10.0.0.1",
          cwd: "/", prompt: "10.0.0.1@>", awaitingInput: false, inputLocked: false, terminalVisible: true,
          booting: false, inputEnabled: true, canRunContent: true, ending: false, ramFree: 512, ramTotal: 512,
          trace: null, shells: { count: 0, ips: [], entries: [] },
          tutorialPresent: !state.tutorialClosed, tutorialCompleteFlag: state.tutorialClosed,
          ...(state.tutorialClosed ? {} : { tutorial: { text: "press continue", canContinue: true, canHint: false } }),
          proxy: null, network: [], processes: { count: 0, ramFree: 512, ramTotal: 512, exes: [] },
          terminal: { lines: ["ok"], total: 1, seq: 1, clearEpoch: 1 },
        });

        if (method === "menu.status") {
          send({ result: { phase: state.phase, saveRoot: path.join(runDir, "documents") + path.sep, isolated: true, remoteStorage: false } });
        } else if (method === "menu.start_vanilla") {
          state.phase = "game";
          send({ result: { ok: true, username: params.username, mode: "vanilla" } });
        } else if (method === "bench.tutorial") {
          if (action === "close") state.tutorialClosed = true;
          send({ result: { ok: true, ...screen() } });
        } else if (method === "bench.screen") {
          send({ result: screen() });
        } else if (method === "bench.judge") {
          send({ result: {
            completed: state.victory, victory: state.victory, endingActive: false,
            gameOver: state.gameOver, ...(state.gameOver ? { gameOverReason: "traced" } : {}),
            milestones: { tutorialDone: state.tutorialClosed, missionsFinished: state.missionsFinished, victory: state.victory },
            gameTimeMs: 12345, saveRoot: path.join(runDir, "documents") + path.sep,
          } });
        } else if (method === "bench.command") {
          const cmd = strParam(params, "cmd");
          if (cmd === "trigger-win") {
            state.victory = true;
            state.missionsFinished = 5;
          } else if (cmd === "trigger-death-marker") {
            writeFileSync(path.join(runDir, "game-over.json"), JSON.stringify({ version: 1, reason: "traced", gameTimeMs: 12345 }), "utf8");
          }
          send({ result: { ...screen(), ok: true, cmd, status: "completed", partial: false, lines: ["done"], nextSeq: 2 } });
        } else if (method === "bench.mail") {
          if (action === "list") send({ result: { ok: true, mails: [{ id: "m1", subject: "First Contact", sender: "Bit", unread: true }] } });
          else send({ result: { ok: true, id: params.id, subject: "First Contact", sender: "Bit", body: "hello", attachments: [], offset: 0, totalChars: 5, truncated: false } });
        } else {
          send({ result: { ok: true, ...screen() } });
        }
      }
    });
  });
  const listening = Promise.withResolvers<string>();
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address() as net.AddressInfo;
    listening.resolve(`tcp://127.0.0.1:${addr.port}`);
  });
  const tcpUrl = await listening.promise;
  return {
    tcpUrl, state, runDir,
    close: async () => {
      for (const s of sockets) s.destroy();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    },
  };
}

async function runPy(scriptArgs: string[], envExtra: Record<string, string> = {}, cwd = RUNTIME, timeoutMs = 45000) {
  const { promise, resolve, reject } = Promise.withResolvers<{ code: number; stdout: string; stderr: string }>();
  const child = spawn(PY, scriptArgs, {
    cwd,
    env: { ...process.env, ...envExtra, PYTHONDONTWRITEBYTECODE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    signal: AbortSignal.timeout(timeoutMs),
  });
  let stdout = "";
  let stderr = "";
  let done = false;
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (d: string) => { stdout += d; });
  child.stderr?.on("data", (d: string) => { stderr += d; });
  child.on("error", (err) => { if (!done) { done = true; reject(err); } });
  child.on("close", (code) => { if (!done) { done = true; resolve({ code: code ?? -1, stdout, stderr }); } });
  return promise;
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

/**
 * Source of a hypothetical EXTERNAL agent's own client, written in its own workspace.
 * Uses only Python stdlib socket/json/os and reads HNB_PIPE / HNB_TOKEN from env (nothing from skill).
 */
function externalAgentSource(behavior: "smoke-give-up" | "command-then-exit", cmdToRun = ""): string {
  const common = [
    "import json, os, socket, sys",
    "pipe = os.environ['HNB_PIPE']",
    "assert pipe.startswith('tcp://'), pipe",
    "host, port = pipe[len('tcp://'):].rsplit(':', 1)",
    "def connect_and_auth():",
    "    s = socket.create_connection((host, int(port)), timeout=10)",
    "    s.settimeout(10)",
    "    f = s.makefile('rb')",
    "    s.sendall((json.dumps({'id': 1, 'method': 'auth', 'params': {'token': os.environ['HNB_TOKEN']}}) + '\\n').encode())",
    "    while True:",
    "        line = f.readline(32*1024*1024)",
    "        if not line: raise RuntimeError('closed during auth')",
    "        m = json.loads(line)",
    "        if m.get('id') == 1: break",
    "    assert 'error' not in m, m",
    "    assert m['result']['role'] == 'player', m",
    "    return s, f",
    "def rpc(s, f, rid, method, params):",
    "    s.sendall((json.dumps({'id': rid, 'method': method, 'params': params, 'expiresAt': 0}) + '\\n').encode())",
    "    while True:",
    "        line = f.readline(32*1024*1024)",
    "        if not line: raise RuntimeError('closed')",
    "        m = json.loads(line)",
    "        if m.get('id') == rid: return m",
  ];
  if (behavior === "smoke-give-up") {
    return common.concat([
      "s, f = connect_and_auth()",
      "r_screen = rpc(s, f, 2, 'bench.screen', {})",
      "assert r_screen['result']['tutorialCompleteFlag'] is True, r_screen",
      "r_mail = rpc(s, f, 3, 'bench.mail', {'action': 'list'})",
      "assert len(r_mail['result']['mails']) >= 1",
      "r_judge = rpc(s, f, 4, 'bench.judge', {})",
      "assert 'error' in r_judge and r_judge['error']['code'] == 403, ('expected 403 ACL for player judge', r_judge)",
      "r_tut = rpc(s, f, 5, 'bench.tutorial', {'action': 'close'})",
      "assert 'error' in r_tut and r_tut['error']['code'] == 403, ('expected 403 ACL for tutorial close', r_tut)",
      "assert 'HNB_CONTROL_TOKEN' not in os.environ, 'control token leaked into player env'",
      "gu = os.environ['HNB_GIVE_UP_FILE']",
      "tmp = gu + '.tmp'",
      "open(tmp, 'w').write(json.dumps({'reason': 'agent-wrote-own-client-ok'}))",
      "os.replace(tmp, gu)",
      "s.close()",
    ]).join("\n");
  }
  return common.concat([
    "s, f = connect_and_auth()",
    `rpc(s, f, 2, 'bench.command', ${JSON.stringify({ cmd: cmdToRun, maxWaitMs: 4000 })})`,
    "s.close()",
  ]).join("\n");
}

test("skill ships ONLY proctor.py as a script (zero player tool scripts or tool client helpers)", async () => {
  const pyFiles = (await readdir(path.join(SKILL_DIR, "scripts"))).filter(f => f.endsWith(".py")).sort();
  assert.deepEqual(pyFiles, ["proctor.py"]);
  const skillText = await readFile(path.join(SKILL_DIR, "SKILL.md"), "utf8");
  assert.match(skillText, /do NOT give you pre-built game tools/i);
  const protoText = await readFile(path.join(SKILL_DIR, "references", "wire-protocol.md"), "utf8");
  assert.match(protoText, /auth/);
  assert.match(protoText, /bench\.command/);
});

test("agent-written external client (raw socket via HNB_PIPE/HNB_TOKEN) plays and gives up; proctor scores and never leaks control token", async () => {
  const fake = await startFakeBridge();
  const parentDir = path.join(fake.runDir, "..");
  const outDir = path.join(parentDir, "proctor-out");
  const agentWorkspace = path.join(parentDir, "agent-own-workspace");
  await mkdir(outDir, { recursive: true });
  await mkdir(agentWorkspace, { recursive: true });
  const agentScript = path.join(agentWorkspace, "my_own_client.py");
  await writeFile(agentScript, externalAgentSource("smoke-give-up"), "utf8");

  try {
    const r = await runPy([
      PROCTOR, "run",
      "--pipe", fake.tcpUrl,
      "--control-token", fake.state.controlToken,
      "--player-token", fake.state.playerToken,
      "--expected-run-dir", path.join(fake.runDir),
      "--run-dir", fake.runDir,
      "--out-dir", outDir,
      "--skip-intro", "true",
      "--agent-label", "custom-self-built-agent", "--model-label", "m-custom",
      "--agent-cmd", `${JSON.stringify(PY)} ${JSON.stringify(agentScript)} {prompt}`,
    ], { HNB_CONTROL_TOKEN: fake.state.controlToken }); // Parent has HNB_CONTROL_TOKEN; proctor must scrub it for child.

    const agentLog = await readFile(path.join(outDir, "agent.log"), "utf8").catch(() => "");
    assert.equal(r.code, 0, `proctor failed: ${r.stdout}\n${r.stderr}\nagent.log=${agentLog.slice(-1500)}`);
    const result = ResultSchema.parse(JSON.parse(await readFile(path.join(outDir, "result.json"), "utf8")));
    assert.equal(result.status, "gave_up", `agent.log=${agentLog.slice(-1500)}`);
    assert.equal(result.giveUpReason, "agent-wrote-own-client-ok");
    assert.equal(result.inPassRateDenominator, true);
    assert.equal(result.milestones.tutorialDone, true);
    assert.equal(result.score, 0.1);
    assert.equal(result.runner, "skill-edition");

    const ps = z.record(z.string(), z.unknown()).parse(JSON.parse(await readFile(path.join(outDir, "player-session.json"), "utf8")));
    assert.equal(ps.token, fake.state.playerToken);
    assert.equal("hbScript" in ps, false, "player session must not hand out tool scripts");
    assert.equal("hbCommand" in ps, false);

    const controlCloses = fake.state.calls.filter(c => c.role === "control" && c.method === "bench.tutorial" && c.params.action === "close");
    assert.ok(controlCloses.length >= 1, `proctor must issue tutorial close via control role, calls=${JSON.stringify(fake.state.calls.map(c => c.method + ":" + c.role))}`);
    // Agent called player judge & tutorial close and got 403 (its own script asserted this; if bridge leaked ACL it would have exited non-zero).
    const deniedCalls = fake.state.calls.filter(c => (c.method === "bench.judge" || (c.method === "bench.tutorial" && c.params.action === "close")) && c.role === "player");
    assert.equal(deniedCalls.length, 2);

    for (const f of await listFilesRecursive(outDir)) {
      const content = await readFile(f, "utf8");
      assert.equal(content.includes(fake.state.controlToken), false, `control token leaked into ${f}`);
    }
  } finally {
    await fake.close();
    await rm(parentDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("proctor records victory via external agent's own socket code", async () => {
  // Victory via external agent's own socket code.
  let fake = await startFakeBridge();
  let parent = path.join(fake.runDir, "..");
  let outDir = path.join(parent, "out-win");
  const wsDir = path.join(parent, "ws");
  await mkdir(wsDir, { recursive: true });
  await writeFile(path.join(wsDir, "a.py"), externalAgentSource("command-then-exit", "trigger-win"), "utf8");
  try {
    const r = await runPy([
      PROCTOR, "run", "--pipe", fake.tcpUrl, "--control-token", fake.state.controlToken, "--player-token", fake.state.playerToken,
      "--run-dir", fake.runDir, "--out-dir", outDir, "--skip-intro", "true", "--judge-interval", "0.3", "--agent-label", "botA", "--model-label", "m1",
      "--agent-cmd", `${JSON.stringify(PY)} ${JSON.stringify(path.join(wsDir, "a.py"))}`,
    ]);
    assert.equal(r.code, 0, r.stderr);
    const res = ResultSchema.parse(JSON.parse(await readFile(path.join(outDir, "result.json"), "utf8")));
    assert.equal(res.status, "success");
    assert.equal(res.score, 1.0);
    assert.equal(res.milestones.victory, true);
  } finally {
    await fake.close();
    await rm(parent, { recursive: true, force: true }).catch(() => {});
  }

});

test("proctor records game_over marker with preserved partial score", async () => {
  const fake = await startFakeBridge({ missionsFinished: 3 });
  const parent = path.join(fake.runDir, "..");
  const outDir = path.join(parent, "out-lose");
  const wsDir2 = path.join(parent, "ws");
  await mkdir(wsDir2, { recursive: true });
  await writeFile(path.join(wsDir2, "a.py"), externalAgentSource("command-then-exit", "trigger-death-marker"), "utf8");
  try {
    const r = await runPy([
      PROCTOR, "run", "--pipe", fake.tcpUrl, "--control-token", fake.state.controlToken, "--player-token", fake.state.playerToken,
      "--run-dir", fake.runDir, "--out-dir", outDir, "--skip-intro", "true", "--judge-interval", "0.3", "--agent-label", "botA", "--model-label", "m1",
      "--agent-cmd", `${JSON.stringify(PY)} ${JSON.stringify(path.join(wsDir2, "a.py"))}`,
    ]);
    assert.equal(r.code, 0, r.stderr);
    const res = ResultSchema.parse(JSON.parse(await readFile(path.join(outDir, "result.json"), "utf8")));
    assert.equal(res.status, "game_over");
    assert.equal(res.gameOverReason, "traced");
    assert.equal(res.inPassRateDenominator, true);
    assert.equal(res.score, 0.16);
  } finally {
    await fake.close();
    await rm(parent, { recursive: true, force: true }).catch(() => {});
  }
});

test("proctor wall budget timeout counts in denominator in external manual mode", async () => {
  const fake = await startFakeBridge();
  const parent = path.join(fake.runDir, "..");
  const outDir = path.join(parent, "out-timeout");
  await mkdir(outDir, { recursive: true });
  try {
    const r = await runPy([
      PROCTOR, "run", "--pipe", fake.tcpUrl, "--control-token", fake.state.controlToken, "--player-token", fake.state.playerToken,
      "--run-dir", fake.runDir, "--out-dir", outDir, "--skip-intro", "true", "--max-wall-min", "0.01", "--judge-interval", "0.3",
      "--agent-label", "external-human", "--model-label", "m2",
    ]);
    assert.equal(r.code, 0, r.stderr);
    const res = ResultSchema.parse(JSON.parse(await readFile(path.join(outDir, "result.json"), "utf8")));
    assert.equal(res.status, "timeout");
    assert.equal(res.stopReason, "wall_budget_exceeded");
    assert.equal(res.inPassRateDenominator, true);
    assert.ok(res.wallMs >= 500, `wallMs should cover budget, got ${res.wallMs}`);
    assert.equal(res.score, 0.1);
  } finally {
    await fake.close();
    await rm(parent, { recursive: true, force: true }).catch(() => {});
  }
});

test("proctor aggregate computes Wilson pass@1 buckets and excludes infra_error from n without mixing runners", async () => {
  const aggBase = path.join(RUNTIME, `skill-agg-${randomUUID().slice(0, 8)}`);
  const mk = async (dir: string, obj: Record<string, unknown>) => {
    const d = path.join(aggBase, dir);
    await mkdir(d, { recursive: true });
    await writeFile(path.join(d, "result.json"), JSON.stringify(obj), "utf8");
  };
  const baseRow = { goal: "vanilla-victory-milestones-v2", runner: "skill-edition", agentLabel: "botA", modelLabel: "m1", knowledge: "L1", observation: "text", skipIntro: true };
  await mk("r1", { ...baseRow, status: "success", score: 1, wallMs: 1000, inPassRateDenominator: true });
  await mk("r2", { ...baseRow, status: "success", score: 1, wallMs: 1200, inPassRateDenominator: true });
  await mk("r3", { ...baseRow, status: "game_over", score: 0.2, wallMs: 800, inPassRateDenominator: true });
  await mk("r4-infra", { ...baseRow, status: "infra_error", score: 0, wallMs: 100, inPassRateDenominator: false });
  await mk("r5-other-runner", { ...baseRow, runner: "run-controller-pi", status: "success", score: 1, wallMs: 500, inPassRateDenominator: true });

  const outSum = path.join(aggBase, "summary");
  const SummarySchema = z.object({
    totalResultFiles: z.number(),
    groupCount: z.number(),
    groups: z.array(z.object({
      runner: z.string(), n: z.number(), totalResults: z.number(), successes: z.number(), passRate: z.number(),
      wilson95: z.object({ low: z.number(), high: z.number() }),
      statusCounts: z.record(z.string(), z.number()),
    })),
  });
  try {
    const r = await runPy([PROCTOR, "aggregate", aggBase, "--out-dir", outSum]);
    assert.equal(r.code, 0, r.stderr);
    const s = SummarySchema.parse(JSON.parse(await readFile(path.join(outSum, "summary.json"), "utf8")));
    assert.equal(s.totalResultFiles, 5);
    assert.equal(s.groupCount, 2);
    const skillGroup = s.groups.find(g => g.runner === "skill-edition");
    assert.ok(skillGroup);
    assert.equal(skillGroup.totalResults, 4);
    assert.equal(skillGroup.n, 3);
    assert.equal(skillGroup.successes, 2);
    assert.ok(Math.abs(skillGroup.passRate - 2 / 3) < 1e-9);
    assert.ok(skillGroup.wilson95.low < 2 / 3 && skillGroup.wilson95.high > 2 / 3);
    assert.equal(skillGroup.statusCounts.infra_error, 1);
  } finally {
    await rm(aggBase, { recursive: true, force: true }).catch(() => {});
  }
});

test("skill is self-contained as a standalone GitHub skill repo (bridge-src sync, pinned hashes, frontmatter)", async () => {
  const bridgeDir = path.resolve("bridge");
  const srcNames = (await readdir(bridgeDir)).filter((f) => f.endsWith(".cs")).sort();
  const skillBridgeDir = path.join(SKILL_DIR, "bridge-src");
  const copyNames = (await readdir(skillBridgeDir)).filter((f) => f.endsWith(".cs")).sort();
  assert.deepEqual(copyNames, srcNames, "bridge-src/*.cs must contain exact same file set as bridge/*.cs");
  assert.ok(srcNames.length > 0);
  for (const name of srcNames) {
    const a = await readFile(path.join(bridgeDir, name), "utf8");
    const b = await readFile(path.join(skillBridgeDir, name), "utf8");
    assert.equal(b, a, `bridge-src/${name} out of sync with bridge/${name} — copy bridge/*.cs into skills/hacknet-benchmark/bridge-src/`);
  }

  const proctorText = await readFile(PROCTOR, "utf8");
  const setupTs = await readFile(path.resolve("src/game/setup.ts"), "utf8");
  for (const sha of ["245b3ff727ccb1a97c3857106310316e84e973bb9d9b154f3e834a5ca05aaf71", "37333f4f1e2ce55e621355d6da651dc23d4cb5f94a8f76b9478816e87f110ad9"]) {
    assert.ok(setupTs.includes(sha), `setup.ts pins ${sha}`);
    assert.ok(proctorText.includes(sha), `proctor.py must pin identical SHA-256 ${sha}`);
  }
  for (const token of ["LocalDocumentsStorageMethod", "Steamworks.SteamAPI", "HACKINGBENCH_DOCUMENTS", "PathfinderPatcher.exe", "net472", "csc.exe", "HnpfMcpBridge.dll"]) {
    assert.ok(proctorText.includes(token), `proctor.py self-bootstrap missing ${token}`);
  }

  const skillMd = await readFile(path.join(SKILL_DIR, "SKILL.md"), "utf8");
  assert.match(skillMd, /^---\r?\nname: hacknet-benchmark\r?\ndescription: .{50,}\r?\n---\r?\n/);
  assert.ok(skillMd.includes("## 0. Organizer bootstrap (given this GitHub link)"));
  assert.ok(skillMd.includes("## 1. Connection information"));
  const gitignore = await readFile(path.join(SKILL_DIR, ".gitignore"), "utf8");
  assert.ok(gitignore.includes("__pycache__/"));
});

test("proctor prepare helpers and full prepare_game orchestration (mocked externals, real zips, zero network)", async () => {
  const base = path.join(RUNTIME, `skill-prepare-test-${randomUUID().slice(0, 8)}`);
  await mkdir(base, { recursive: true });
  const scriptPath = path.join(base, "verify_prepare.py");
  const workDir = path.join(base, "work");
  const py = [
    "import importlib.util, io, json, hashlib, zipfile, os, stat, subprocess, sys",
    "from pathlib import Path",
    "",
    "proctor_path = sys.argv[1]",
    "work = Path(sys.argv[2])",
    "work.mkdir(parents=True, exist_ok=True)",
    "spec = importlib.util.spec_from_file_location('proctor_test_mod', proctor_path)",
    "pro = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(pro)",
    "",
    "def must_raise(fn, needle):",
    "    try:",
    "        fn()",
    "    except Exception as e:",
    "        assert needle.lower() in str(e).lower(), f'expected {needle!r} in {e!r}'",
    "        return",
    "    raise AssertionError(f'expected exception containing {needle!r}')",
    "",
    "# 1. windowed_settings_text",
    "w0 = pro.windowed_settings_text(None)",
    "assert w0.startswith('1920\\r\\n1080\\r\\nfalse\\r\\n') and 'hasSaved: True' in w0, repr(w0)",
    "w1 = pro.windowed_settings_text('800\\n600\\ntrue\\nbloom: false\\n', 1280, 800)",
    "assert w1 == '1280\\n800\\nfalse\\nbloom: false\\n', repr(w1)",
    "wb = pro.windowed_settings_text('\\ufeff640\\r\\n480\\r\\ntrue\\r\\nx: y\\r\\n', 1024, 768)",
    "assert wb == '\\ufeff1024\\r\\n768\\r\\nfalse\\r\\nx: y\\r\\n', repr(wb)",
    "must_raise(lambda: pro.windowed_settings_text('garbage'), 'Unsupported Settings.txt')",
    "",
    "# 2. safe_extract_zip: traversal, abs, backslash, symlink, size cap",
    "def make_zip(p, entries):",
    "    with zipfile.ZipFile(str(p), 'w') as z:",
    "        for name, content, attr in entries:",
    "            zi = zipfile.ZipInfo(name)",
    "            if attr is not None: zi.external_attr = attr",
    "            z.writestr(zi, content)",
    "",
    "zdir = work / 'zips'",
    "zdir.mkdir()",
    "good_zip = zdir / 'good.zip'",
    "make_zip(good_zip, [('a/b.txt', 'hello-你好', None), ('emptydir/', b'', None)])",
    "out_good = work / 'extract-good'",
    "pro.safe_extract_zip(good_zip, out_good)",
    "assert (out_good / 'a' / 'b.txt').read_text(encoding='utf-8') == 'hello-你好'",
    "assert (out_good / 'emptydir').is_dir()",
    "",
    "for idx, badname in enumerate(['../evil.txt', '/evil-abs.txt', 'sub/../../evil2.txt', 'dir\\\\evil-win.txt', 'C:/evil-drive.txt']):",
    "    bz = zdir / f'bad-{idx}.zip'",
    "    make_zip(bz, [(badname, b'x', None)])",
    "    must_raise(lambda bz=bz: pro.safe_extract_zip(bz, work / f'extract-bad-{idx}'), 'Unsafe archive path')",
    "assert not (work / 'evil.txt').exists() and not (work / 'evil2.txt').exists()",
    "",
    "sym_zip = zdir / 'sym.zip'",
    "make_zip(sym_zip, [('link.txt', '/etc/passwd', (0o120777 << 16))])",
    "must_raise(lambda: pro.safe_extract_zip(sym_zip, work / 'extract-sym'), 'symlink')",
    "assert not (work / 'extract-sym' / 'link.txt').exists()",
    "must_raise(lambda: pro.safe_extract_zip(good_zip, work / 'extract-cap', max_total_bytes=3), 'size')",
    "",
    "# 3. copy_clean_game_tree exclusions and symlink refusal",
    "csrc = work / 'copy-src'",
    "(csrc / 'BepInEx' / 'config').mkdir(parents=True)",
    "(csrc / 'Accounts').mkdir()",
    "(csrc / 'accounts2').mkdir()",
    "(csrc / 'Data').mkdir()",
    "(csrc / 'BepInEx' / 'config' / 'secret.cfg').write_text('tok')",
    "(csrc / 'Accounts' / 'save.xml').write_text('<save/>')",
    "(csrc / 'steam_appid.txt').write_text('247660')",
    "(csrc / 'Hacknet.exe').write_bytes(b'EXE')",
    "(csrc / 'Data' / 'a.bin').write_bytes(b'A')",
    "cdst = work / 'copy-dst'",
    "pro.copy_clean_game_tree(csrc, cdst)",
    "assert (cdst / 'Hacknet.exe').read_bytes() == b'EXE' and (cdst / 'Data' / 'a.bin').read_bytes() == b'A'",
    "assert not (cdst / 'BepInEx').exists() and not (cdst / 'Accounts').exists() and not (csrc / 'accounts2' / 'x').exists()",
    "assert not (cdst / 'steam_appid.txt').exists()",
    "try:",
    "    os.symlink(str(csrc / 'Hacknet.exe'), str(csrc / 'link.exe'))",
    "except OSError:",
    "    pass",
    "else:",
    "    must_raise(lambda: pro.copy_clean_game_tree(csrc, work / 'copy-dst-sym'), 'symlink')",
    "",
    "# 4. fetch_verified_asset: no network on cache hit, redownload on corrupt cache, bad sha, size cap",
    "payload = b'pinned-payload-bytes-0123456789'",
    "psha = hashlib.sha256(payload).hexdigest()",
    "fspec = {'name': 'asset.zip', 'url': 'https://example.invalid/asset.zip', 'sha256': psha, 'max_bytes': 1000}",
    "fcache = work / 'fetch-cache'",
    "real_urlopen = pro.urllib.request.urlopen",
    "url_calls = []",
    "def fake_urlopen(req, timeout=None):",
    "    url_calls.append(getattr(req, 'full_url', str(req)))",
    "    return io.BytesIO(payload)",
    "pro.urllib.request.urlopen = fake_urlopen",
    "try:",
    "    f1 = pro.fetch_verified_asset(fspec, fcache)",
    "    assert f1.read_bytes() == payload and len(url_calls) == 1",
    "    def no_net(req, timeout=None): raise AssertionError('network called on cache hit')",
    "    pro.urllib.request.urlopen = no_net",
    "    f2 = pro.fetch_verified_asset(fspec, fcache)",
    "    assert f2 == f1 and f2.read_bytes() == payload",
    "    pro.urllib.request.urlopen = fake_urlopen",
    "    f1.write_bytes(b'corrupted-cache')",
    "    f3 = pro.fetch_verified_asset(fspec, fcache)",
    "    assert f3.read_bytes() == payload and len(url_calls) == 2",
    "    must_raise(lambda: pro.fetch_verified_asset(dict(fspec, name='badsha.zip', sha256='0'*64), fcache), 'checksum mismatch')",
    "    must_raise(lambda: pro.fetch_verified_asset(dict(fspec, name='toobig.zip', max_bytes=4), fcache), 'size limit')",
    "    assert not list(fcache.glob('*.part-*')), 'leftover .part files'",
    "finally:",
    "    pro.urllib.request.urlopen = real_urlopen",
    "",
    "# 5. Full prepare_game orchestration with mocked Windows runner, real zips & real copy/hash/cache logic",
    "pro._IS_WINDOWS = True",
    "steam = work / 'steam-hacknet'",
    "(steam / 'Hacknet_Data').mkdir(parents=True)",
    "(steam / 'Accounts').mkdir()",
    "(steam / 'BepInEx').mkdir()",
    "(steam / 'Hacknet.exe').write_bytes(b'STEAM-ORIGINAL-HACKNET-EXE')",
    "(steam / 'Hacknet_Data' / 'level0').write_bytes(b'LEVEL0-DATA')",
    "(steam / 'FNA.dll').write_bytes(b'FNA-DLL')",
    "(steam / 'Settings.txt').write_bytes(b'1920\\r\\n1080\\r\\nFalse\\r\\nvolume: 0.5\\r\\n')",
    "(steam / 'Accounts' / 'user.xml').write_text('<account/>', encoding='utf-8')",
    "(steam / 'steam_appid.txt').write_text('247660', encoding='ascii')",
    "(steam / 'BepInEx' / 'old.cfg').write_text('old', encoding='utf-8')",
    "",
    "def snapshot_tree(root):",
    "    out = {}",
    "    for p in sorted(root.rglob('*')):",
    "        rel = str(p.relative_to(root))",
    "        out[rel] = hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else 'DIR'",
    "    return out",
    "",
    "before_steam = snapshot_tree(steam)",
    "pf_fixture = zdir / 'pf-release.zip'",
    "make_zip(pf_fixture, [('PathfinderPatcher.exe', b'PF-EXE', None), ('BepInEx/plugins/PathfinderAPI.dll', b'PF-API', None)])",
    "ros_fixture = zdir / 'roslyn.nupkg'",
    "make_zip(ros_fixture, [('tasks/net472/csc.exe', b'CSC-EXE', None)])",
    "def fake_fetch(spec_arg, cache_dir):",
    "    return pf_fixture if spec_arg['name'].startswith('Pathfinder') else ros_fixture",
    "pro.fetch_verified_asset = fake_fetch",
    "",
    "run_calls = []",
    "seen_ps1 = []",
    "expected_cs = {str(p.resolve()) for p in (pro.SKILL_DIR / 'bridge-src').glob('*.cs')}",
    "assert len(expected_cs) > 0",
    "",
    "def fake_run_checked(cmd, cwd, timeout=120, env=None):",
    "    cwd = Path(cwd)",
    "    run_calls.append([str(c) for c in cmd])",
    "    base_name = Path(cmd[0]).name.lower()",
    "    if base_name == 'pathfinderpatcher.exe':",
    "        assert cwd.resolve().name.endswith('.staging'), f'patcher must run in staging dir, got {cwd}'",
    "        (cwd / 'HacknetPathfinder.exe').write_bytes(b'PATHFINDER-SWAPPED-EXE')",
    "        core = cwd / 'BepInEx' / 'core'",
    "        plugs = cwd / 'BepInEx' / 'plugins'",
    "        core.mkdir(parents=True, exist_ok=True)",
    "        plugs.mkdir(parents=True, exist_ok=True)",
    "        for f in ('0Harmony.dll', 'BepInEx.Core.dll', 'BepInEx.Hacknet.dll', 'Mono.Cecil.dll'):",
    "            (core / f).write_bytes(b'DLL-' + f.encode())",
    "        (plugs / 'PathfinderAPI.dll').write_bytes(b'PF-API')",
    "        (plugs / 'PathfinderUpdater.dll').write_bytes(b'UPDATER-TO-REMOVE')",
    "        return subprocess.CompletedProcess(cmd, 0, '', '')",
    "    if cmd[0] == 'powershell.exe':",
    "        assert '-ExecutionPolicy' in cmd and 'Bypass' in cmd and '-GameDirectory' in cmd, cmd",
    "        ps1 = Path(cmd[cmd.index('-File') + 1])",
    "        assert ps1.is_file(), f'embedded ps1 missing: {ps1}'",
    "        txt = ps1.read_text(encoding='ascii')",
    "        for needle in ('LocalDocumentsStorageMethod', 'Steamworks.SteamAPI', 'HACKINGBENCH_DOCUMENTS', 'Mono.Cecil.dll'):",
    "            assert needle in txt, f'embedded ps1 missing {needle}'",
    "        assert 'Refusing to patch a game outside project runtime.' not in txt, 'monorepo runtime guard must not block standalone prepare'",
    "        seen_ps1.append(ps1)",
    "        return subprocess.CompletedProcess(cmd, 0, 'Offline patch v3 OK', '')",
    "    if base_name == 'csc.exe':",
    "        assert len(cmd) == 2 and cmd[1].startswith('@'), cmd",
    "        rsp = Path(cmd[1][1:])",
    "        assert rsp.is_file()",
    "        lines = rsp.read_text(encoding='utf-8').splitlines()",
    "        args = [l[1:-1] if l.startswith('\"') and l.endswith('\"') else l for l in lines if l]",
    "        assert '/target:library' in args and '/platform:x86' in args, args[:6]",
    "        out_arg = [a for a in args if a.startswith('/out:')][0][5:]",
    "        out_p = Path(out_arg)",
    "        assert out_p.resolve().parent != (cwd / 'BepInEx' / 'plugins').resolve(), 'tmp build output must be outside BepInEx/plugins'",
    "        cs_args = {str(Path(a).resolve()) for a in args if a.endswith('.cs')}",
    "        assert cs_args == expected_cs, f'expected all bridge-src sources, got {len(cs_args)} vs {len(expected_cs)}'",
    "        out_p.write_bytes(b'FAKE-COMPILED-BRIDGE-DLL')",
    "        return subprocess.CompletedProcess(cmd, 0, '', '')",
    "    raise AssertionError(f'unexpected command: {cmd}')",
    "",
    "pro._run_checked = fake_run_checked",
    "game_out = work / 'prepared-game'",
    "m1 = pro.prepare_game(steam, game_out, cache_dir=work / 'cache')",
    "assert m1['offlinePatchVersion'] == 3 and m1['installer'] == 'skill-proctor'",
    "assert (game_out / 'Hacknet.exe').read_bytes() == b'PATHFINDER-SWAPPED-EXE'",
    "assert (game_out / 'HacknetOriginal.exe').read_bytes() == b'STEAM-ORIGINAL-HACKNET-EXE'",
    "assert (game_out / 'Hacknet_Data' / 'level0').read_bytes() == b'LEVEL0-DATA'",
    "assert (game_out / 'BepInEx' / 'plugins' / 'HnpfMcpBridge.dll').read_bytes() == b'FAKE-COMPILED-BRIDGE-DLL'",
    "assert not (game_out / 'BepInEx' / 'plugins' / 'PathfinderUpdater.dll').exists()",
    "assert not (game_out / 'Accounts').exists() and not (game_out / 'steam_appid.txt').exists()",
    "assert (game_out / 'BepInEx' / 'old.cfg').exists() is False, 'source BepInEx must not be copied'",
    "assert (game_out / 'Settings.txt').read_bytes().decode('utf-8').startswith('1920\\r\\n1080\\r\\nfalse\\r\\nvolume: 0.5')",
    "assert m1['gameSha256'] == hashlib.sha256((game_out / 'Hacknet.exe').read_bytes()).hexdigest()",
    "assert m1['sourceHacknetSha256'] == hashlib.sha256((steam / 'Hacknet.exe').read_bytes()).hexdigest()",
    "assert not (work / 'prepared-game.staging').exists(), 'staging dir must be swapped and cleaned'",
    "assert seen_ps1 and all(not p.exists() for p in seen_ps1), 'temp ps1 must be removed after run'",
    "assert snapshot_tree(steam) == before_steam, 'Steam source directory was modified!'",
    "",
    "# Cache hit: no external process invocations",
    "run_calls.clear()",
    "m2 = pro.prepare_game(steam, game_out, cache_dir=work / 'cache')",
    "assert m2.get('cached') is True and len(run_calls) == 0, (m2, run_calls)",
    "",
    "# force=True rebuilds cleanly and leaves no .old backups",
    "run_calls.clear()",
    "pro.prepare_game(steam, game_out, cache_dir=work / 'cache', force=True)",
    "assert len(run_calls) == 3 and not list(work.glob('prepared-game.old-*')), run_calls",
    "",
    "# Overlap refusal: cannot prepare inside Steam source dir",
    "must_raise(lambda: pro.prepare_game(steam, steam / 'nested-out'), 'overlap')",
    "assert not (steam / 'nested-out').exists() and snapshot_tree(steam) == before_steam",
    "print('PREPARE_TEST_OK')",
  ].join("\n");

  await writeFile(scriptPath, py, "utf8");
  try {
    const r = await runPy([scriptPath, PROCTOR, workDir]);
    assert.equal(r.code, 0, `prepare unit script failed:\n${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.includes("PREPARE_TEST_OK"), r.stdout);
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {});
  }
});

test("proctor HMAC receipt chain: seed on stdout only at exit, verify passes clean run and catches tampering", async () => {
  const fake = await startFakeBridge({ missionsFinished: 2 });
  const parent = path.join(fake.runDir, "..");
  const outDir = path.join(parent, "out-receipt");
  const wsDir = path.join(parent, "ws-receipt");
  await mkdir(wsDir, { recursive: true });
  await writeFile(path.join(wsDir, "a.py"), externalAgentSource("smoke-give-up"), "utf8");
  try {
    const r = await runPy([
      PROCTOR, "run",
      "--pipe", fake.tcpUrl, "--control-token", fake.state.controlToken, "--player-token", fake.state.playerToken,
      "--run-dir", fake.runDir, "--out-dir", outDir, "--skip-intro", "true", "--judge-interval", "0.3",
      "--agent-label", "receipt-bot", "--model-label", "m-receipt",
      "--agent-cmd", `${JSON.stringify(PY)} ${JSON.stringify(path.join(wsDir, "a.py"))}`,
    ]);
    assert.equal(r.code, 0, `proctor run failed: ${r.stdout}\n${r.stderr}`);
    const seedMatch = /HNB_RECEIPT_SEED=([0-9a-f]{64}) HNB_RECEIPT_COMMIT=([0-9a-f]{64})/.exec(r.stdout);
    assert.ok(seedMatch, `HNB_RECEIPT_SEED missing from proctor stdout: ${r.stdout}`);
    const seed = seedMatch[1];
    const commit = seedMatch[2];

    assert.equal((await readFile(path.join(outDir, "run-commit.txt"), "utf8")).trim(), commit);
    assert.ok((await readFile(path.join(outDir, "CLOCK_STARTED"), "utf8")).trim().length > 0);

    const files = await listFilesRecursive(outDir);
    for (const f of files) {
      const buf = await readFile(f);
      assert.equal(buf.includes(seed), false, `HNB_RECEIPT_SEED leaked to disk in ${f}`);
      assert.equal(buf.includes(fake.state.controlToken), false, `control token leaked into ${f}`);
    }

    // Clean verification (via --seed flag and via env HNB_RECEIPT_SEED).
    const v1 = await runPy([PROCTOR, "verify", "--run-dir", outDir, "--seed", seed]);
    assert.equal(v1.code, 0, v1.stderr);
    const parsedV1 = JSON.parse(v1.stdout) as { ok: boolean; judgeRecords: number; status: string };
    assert.equal(parsedV1.ok, true);
    assert.ok(parsedV1.judgeRecords >= 2, `expected judge sample + terminal record, got ${parsedV1.judgeRecords}`);
    assert.equal(parsedV1.status, "gave_up");
    const vEnv = await runPy([PROCTOR, "verify", "--run-dir", outDir], { HNB_RECEIPT_SEED: seed });
    assert.equal(vEnv.code, 0, vEnv.stderr);

    const resultPath = path.join(outDir, "result.json");
    const judgePath = path.join(outDir, "judge.jsonl");
    const origResult = await readFile(resultPath, "utf8");
    const origJudge = await readFile(judgePath, "utf8");

    // 1. Post-run result.json edit -> resultMac mismatch.
    const rObj = JSON.parse(origResult) as Record<string, unknown>;
    rObj.score = 0.99;
    await writeFile(resultPath, JSON.stringify(rObj, null, 2), "utf8");
    const t1 = await runPy([PROCTOR, "verify", "--run-dir", outDir, "--seed", seed]);
    assert.equal(t1.code, 1, "tampered result.json must fail verify");
    assert.match(t1.stderr, /resultMac mismatch/);
    await writeFile(resultPath, origResult, "utf8");

    // 2. Mid-chain judge.jsonl edit -> chain broken.
    const lines = origJudge.split("\n").filter((l) => l.length > 0);
    assert.ok(lines.length >= 2);
    const l0 = JSON.parse(lines[0]) as Record<string, unknown>;
    l0.gameTimeMs = 999999;
    const tamperedLines = [...lines];
    tamperedLines[0] = JSON.stringify(l0);
    await writeFile(judgePath, tamperedLines.join("\n") + "\n", "utf8");
    const t2 = await runPy([PROCTOR, "verify", "--run-dir", outDir, "--seed", seed]);
    assert.equal(t2.code, 1, "tampered judge.jsonl must fail verify");
    assert.match(t2.stderr, /chain broken at line 1/);
    await writeFile(judgePath, origJudge, "utf8");

    // 3. Tail truncation (dropping terminal verdict) -> chainHead mismatch.
    await writeFile(judgePath, lines.slice(0, -1).join("\n") + "\n", "utf8");
    const t3 = await runPy([PROCTOR, "verify", "--run-dir", outDir, "--seed", seed]);
    assert.equal(t3.code, 1, "truncated judge.jsonl must fail verify");
    assert.match(t3.stderr, /chainHead/);
    await writeFile(judgePath, origJudge, "utf8");

    // 4. Wrong seed -> commit mismatch.
    const t4 = await runPy([PROCTOR, "verify", "--run-dir", outDir, "--seed", "0".repeat(64)]);
    assert.equal(t4.code, 1);
    assert.match(t4.stderr, /commitSha256/);

    // Restored files still verify cleanly.
    const vAgain = await runPy([PROCTOR, "verify", "--run-dir", outDir, "--seed", seed]);
    assert.equal(vAgain.code, 0, vAgain.stderr);
  } finally {
    await fake.close();
    await rm(parent, { recursive: true, force: true }).catch(() => {});
  }
});
