import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { RUNTIME } from "../src/config.js";
import { Bridge } from "../src/game/bridge.js";
import { Player, toCompactJson } from "../src/game/player.js";
import { JsonLines } from "../src/core/jsonl.js";
import extension from "../extension/hacknet-player.js";
import type { CommandView } from "../src/game/protocol.js";

function makeScreen(overrides: Record<string, unknown> = {}) {
  return {
    connectedIP: "10.0.0.42",
    connectedName: "remote-node",
    thisComputerIP: "10.0.0.1",
    cwd: "/home",
    prompt: "10.0.0.42@>",
    awaitingInput: false,
    inputLocked: false,
    terminalVisible: true,
    booting: false,
    inputEnabled: true,
    canRunContent: true,
    ending: false,
    ramFree: 128,
    ramTotal: 256,
    trace: { active: false },
    shells: {
      count: 2,
      ips: ["10.0.0.9", "10.0.0.10"],
      entries: [
        { pid: 11, hostIP: "10.0.0.9", state: 1, targetIP: "10.0.0.42" },
        { pid: 12, hostIP: "10.0.0.10", state: 0, targetIP: null },
      ],
    },
    tutorialPresent: true,
    tutorialCompleteFlag: false,
    proxy: { hasProxy: true, proxyActive: true, overloadTicks: 0.45 },
    network: [],
    processes: { count: 0, ramFree: 128, ramTotal: 256, exes: [] },
    tutorial: { text: "tutorial text", canContinue: true, canHint: false },
    terminal: { lines: [], total: 0, seq: 1, clearEpoch: 1 },
    ...overrides,
  };
}

test("player tool JSON schemas never emit anyOf/oneOf/allOf incompatible with strict proxies", () => {
  const schemas: Array<{ name: string; parameters: unknown }> = [];
  const mock = {
    registerTool(t: { name: string; parameters: unknown }) {
      schemas.push(t);
    },
    registerCommand() {},
    on() {},
    setActiveTools() {},
    getActiveTools() {
      return [];
    },
    appendEntry() {},
  };
  // Test double exposes only registerTool capture; runtime extension calls lifecycle methods as no-ops.
  extension(mock as never);
  assert.ok(schemas.length >= 10);

  const assertNoUnionBranches = (node: unknown, pathStr: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item, i) => assertNoUnionBranches(item, `${pathStr}[${i}]`));
      return;
    }
    if (!node || typeof node !== "object") return;
    for (const key of ["anyOf", "oneOf", "allOf"])
      assert.equal(key in node, false, `${pathStr} contains forbidden ${key}`);
    for (const [k, v] of Object.entries(node))
      assertNoUnionBranches(v, `${pathStr}.${k}`);
  };

  for (const tool of schemas) assertNoUnionBranches(tool.parameters, tool.name);
});

test("toCompactJson bounds worst-case huge screens into valid JSON preserving key state", () => {
  const huge = makeScreen({
    prompt: "10.0.0.42:/home/user>",
    connectedIP: "203.0.113.77",
    network: Array.from({ length: 500 }, (_, i) => ({
      name: `Network node with long descriptive name ${i} `.repeat(2),
      ip: `10.${i >> 8}.${i & 255}.1`,
      connected: i === 499,
    })),
    processes: {
      count: 300,
      ramFree: 4,
      ramTotal: 256,
      exes: Array.from({ length: 300 }, (_, i) => ({
        pid: 1000 + i,
        name: `VeryLongProcessNameForWindow${i}.exe`,
        type: "ShellOverloaderExe",
        ramCost: 40,
        targetIP: "198.51.100.1",
      })),
    },
    lines: Array.from({ length: 200 }, (_, i) =>
      `delta line ${i} `.repeat(14).padEnd(200, "x"),
    ),
    terminal: {
      lines: Array.from({ length: 200 }, (_, i) =>
        `history line ${i} `.repeat(14).padEnd(200, "x"),
      ),
      total: 5000,
      seq: 9000,
      clearEpoch: 2,
    },
    tutorial: {
      text: "Tutorial instructions. ".repeat(2000),
      hint: "Detailed tutorial hint. ".repeat(1000),
      canContinue: true,
      canHint: true,
    },
  });
  const serialized = toCompactJson(huge);
  const bytes = Buffer.byteLength(serialized);
  assert.ok(bytes <= 6000, `Expected <=6000 bytes, got ${bytes}`);
  const parsed = JSON.parse(serialized);
  assert.equal(parsed.connectedIP, "203.0.113.77");
  assert.equal(parsed.prompt, "10.0.0.42:/home/user>");
  assert.equal(parsed.shells.count, 2);
  assert.deepEqual(parsed.shells.ips, ["10.0.0.9", "10.0.0.10"]);
  assert.equal(parsed.proxy.proxyActive, true);
  assert.equal(parsed.terminal.lines.at(-1)?.includes("history line 199"), true);

  // Even a tight budget stays valid JSON with essential fields.
  const tight = JSON.parse(toCompactJson(huge, 2500));
  assert.equal(tight.connectedIP, "203.0.113.77");
  assert.ok(tight.prompt.includes("10.0.0.42"));
  assert.ok(tight.shells && typeof tight.shells === "object");
  assert.ok("proxy" in tight);

  // Newest tail lines are kept (trimmed from the front) when a compact candidate fits.
  const medium = toCompactJson(
    makeScreen({
      terminal: {
        lines: Array.from({ length: 150 }, (_, i) => `row ${i} ${"y".repeat(120)}`),
        total: 150,
        seq: 150,
        clearEpoch: 1,
      },
      network: [],
    }),
  );
  const parsedMedium = JSON.parse(medium);
  assert.ok(Buffer.byteLength(medium) <= 6000);
  assert.equal(parsedMedium.terminal.lines.at(-1).startsWith("row 149 "), true);

  // Small observations are compact JSON (no pretty-print indentation).
  const small = toCompactJson({ ok: true, items: [1, 2, 3] });
  assert.equal(small, '{"ok":true,"items":[1,2,3]}');
  assert.deepEqual(JSON.parse(small), { ok: true, items: [1, 2, 3] });
});

test("Player.cmd surfaces actionable errors on bridge rejections and never polls history", async () => {
  const cases: Array<[string, RegExp]> = [
    ["awaiting_input", /hn_input/],
    ["input_locked", /hn_wait/],
    ["terminal_hidden", /hn_tutorial|hn_wait/],
    ["blocked_command", /policy/i],
    ["not_ready", /hn_wait/],
    ["busy", /hn_screen/],
  ];
  for (const [reason, expected] of cases) {
    const calls: string[] = [];
    const bridge = {
      call: async (method: string, params: any, _s?: unknown, timeoutMs?: number) => {
        calls.push(method);
        assert.equal(method, "bench.command");
        assert.equal(params.maxWaitMs, 4000);
        assert.equal(timeoutMs, 16000);
        return {
          ...makeScreen({
            prompt: reason === "awaiting_input" ? "Password :" : "> ",
            awaitingInput: reason === "awaiting_input",
          }),
          ok: false,
          status: "rejected",
          partial: false,
          reason,
          cmd: params.cmd,
          lines: [],
          nextSeq: 1,
        } as CommandView;
      },
    } as unknown as Bridge;
    const signal = new AbortController().signal;
    await assert.rejects(
      () => new Player(bridge).cmd("login", signal),
      (err: Error) => {
        assert.match(err.message, expected);
        assert.match(err.message, new RegExp(reason));
        assert.ok(err.message.includes("Prompt:"));
        assert.ok(err.message.includes("awaitingInput:"));
        return true;
      },
    );
    assert.deepEqual(calls, ["bench.command"]);
  }

  // Non-rejected partial running view is returned (not thrown) so model sees partial=true.
  const partialBridge = {
    call: async () => ({
      ...makeScreen(),
      ok: true,
      status: "running",
      partial: true,
      cmd: "SSHCrack",
      lines: ["Cracking port 22..."],
      nextSeq: 12,
    }),
  } as unknown as Bridge;
  const view = await new Player(partialBridge).cmd("SSHCrack 22");
  assert.equal(view.partial, true);
  assert.equal(view.status, "running");
  assert.deepEqual(view.lines, ["Cracking port 22..."]);
});

test("mail, reply, input and hub pass structured params and enforce handle/pagination validation", async () => {
  const calls: Array<[string, any, number | undefined]> = [];
  const bridge = {
    call: async (method: string, params: any, _s?: unknown, timeoutMs?: number) => {
      calls.push([method, params, timeoutMs]);
      return { ok: true };
    },
  } as unknown as Bridge;
  const player = new Player(bridge);

  await player.mail("list");
  await player.mail("read", "m17", undefined, 1200, 2000);
  await assert.rejects(() => player.mail("read", "m17", undefined, -1));
  await assert.rejects(() => player.mail("read", "m17", undefined, 1.5));
  await assert.rejects(() => player.mail("read", "m17", undefined, 0, 0));
  await assert.rejects(() => player.mail("read", "m17", undefined, 0, 99999));

  await player.reply("m17", "complete");
  await assert.rejects(() => player.reply("bad id", "complete"));

  await player.input(["user", "pass"]);
  await player.input("single");
  await assert.rejects(() => player.input(["ok", "bad\nfield"]));
  await assert.rejects(() => player.input(["a\u200bb"]));
  await assert.rejects(() =>
    player.input(Array.from({ length: 9 }, (_, i) => `f${i}`)),
  );

  await player.hub("read", "contract:256", undefined, 40, 800);
  await assert.rejects(() => player.hub("read", "dhs:1"), /DLC|dhs/i);

  assert.deepEqual(calls[0]![1], { action: "list", id: undefined });
  assert.deepEqual(calls[1]![1], {
    action: "read",
    id: "m17",
    offset: 1200,
    limit: 2000,
  });
  assert.deepEqual(calls[2]![1], { id: "m17", answer: "complete" });
  assert.deepEqual(calls[3]![1], { fields: ["user", "pass"] });
  assert.equal(calls[3]![2], Math.max(15000, 2 * 7000 + 8000));
  assert.deepEqual(calls[4]![1], { text: "single" });
  assert.deepEqual(calls.at(-1)![1], {
    action: "read",
    id: "contract:256",
    offset: 40,
    limit: 800,
  });

  // Capture accepts 16MB base64 boundary and rejects above it.
  let capData = "a".repeat(16_000_000);
  const capBridge = {
    call: async () => ({ mimeType: "image/png", data: capData }),
  } as unknown as Bridge;
  assert.equal((await new Player(capBridge).capture()).data.length, 16_000_000);
  capData = "a".repeat(16_000_001);
  await assert.rejects(() => new Player(capBridge).capture(), /screenshot/i);
});

function mockPi() {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Function>();
  const entries: Array<[string, any]> = [];
  let active: string[] = [];
  const pi: any = {
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: (name: string, c: any) => commands.set(name, c),
    on: (event: string, h: Function) => handlers.set(event, h),
    setActiveTools: (names: string[]) => {
      active = [...names];
    },
    getActiveTools: () => active,
    appendEntry: (type: string, data: any) => {
      entries.push([type, data]);
    },
  };
  return { pi, tools, commands, handlers, entries };
}

test("player extension reconnect guard blocks tool calls after session_shutdown without opening sockets", async () => {
  const pipe = path.join(RUNTIME, `pi-ext-test-${randomUUID()}.sock`);
  await mkdir(RUNTIME, { recursive: true });
  let connections = 0;
  const methods: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    const parser = new JsonLines((msg) => {
      methods.push(msg.method);
      const result =
        msg.method === "auth"
          ? { authenticated: true, role: "player", protocol: 2 }
          : makeScreen();
      socket.write(JSON.stringify({ id: msg.id, result }) + "\n");
    });
    socket.on("data", (b) => parser.push(b));
  });
  const listening = Promise.withResolvers<void>();
  server.listen(pipe, () => listening.resolve());
  await listening.promise;

  const prevPipe = process.env.HACKINGBENCH_PIPE;
  const prevToken = process.env.HACKINGBENCH_PIPE_TOKEN;
  const prevNonce = process.env.HACKINGBENCH_RUN_NONCE;
  process.env.HACKINGBENCH_PIPE = pipe;
  process.env.HACKINGBENCH_PIPE_TOKEN = "player-token";
  process.env.HACKINGBENCH_RUN_NONCE = "nonce-123";

  try {
    // Case 1: already-connected extension closed on shutdown refuses queued calls.
    const m1 = mockPi();
    extension(m1.pi);
    m1.handlers.get("session_start")!();
    const screenTool = m1.tools.get("hn_screen");
    const res = await screenTool.execute("t1", {});
    assert.doesNotThrow(() => JSON.parse(res.content[0].text));
    assert.equal(connections, 1);
    assert.deepEqual(methods, ["auth", "bench.screen"]);

    // Handshake command emits protocol 2 and matching nonce.
    await m1.commands.get("bench-status").handler("");
    assert.equal(m1.entries.length, 1);
    assert.equal(m1.entries[0]![0], "bench.ready");
    assert.equal(m1.entries[0]![1].protocol, 2);
    assert.equal(m1.entries[0]![1].nonce, "nonce-123");

    m1.handlers.get("session_shutdown")!();
    await assert.rejects(
      () => screenTool.execute("t2", {}),
      /Session is shutting down/,
    );
    assert.equal(connections, 1, "Must not reconnect after session_shutdown");

    // Case 2: shutdown before any lazy connect must never open a socket.
    const m2 = mockPi();
    extension(m2.pi);
    m2.handlers.get("session_shutdown")!();
    await assert.rejects(
      () => m2.tools.get("hn_screen").execute("t3", {}),
      /Session is shutting down/,
    );
    assert.equal(connections, 1, "Lazy connect must be guarded by closed flag");

    // hn_input validates presence of text or fields before touching bridge.
    const m3 = mockPi();
    extension(m3.pi);
    await assert.rejects(
      () => m3.tools.get("hn_input").execute("t4", {}),
      /text or fields/,
    );
    assert.equal(connections, 1);
  } finally {
    if (prevPipe === undefined) delete process.env.HACKINGBENCH_PIPE;
    else process.env.HACKINGBENCH_PIPE = prevPipe;
    if (prevToken === undefined) delete process.env.HACKINGBENCH_PIPE_TOKEN;
    else process.env.HACKINGBENCH_PIPE_TOKEN = prevToken;
    if (prevNonce === undefined) delete process.env.HACKINGBENCH_RUN_NONCE;
    else process.env.HACKINGBENCH_RUN_NONCE = prevNonce;
    for (const socket of sockets) socket.destroy();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});
