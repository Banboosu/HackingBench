import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdir } from "node:fs/promises";
import { RUNTIME } from "../src/config.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Bridge } from "../src/game/bridge.js";
import { JsonLines } from "../src/core/jsonl.js";
import { Player } from "../src/game/player.js";
import { PLAYER_TOOLS } from "../src/core/safety.js";

async function fake(
  handler: (msg: any, reply: (value: any) => void, socket: net.Socket) => void,
) {
  await mkdir(RUNTIME, { recursive: true });
  const pipe =
    process.platform === "win32"
      ? `\\\\.\\pipe\\hnb-test-${randomUUID()}`
      : path.join(RUNTIME, `hnb-${randomUUID()}.sock`);
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    const parser = new JsonLines((msg) =>
      handler(
        msg,
        (value) =>
          socket.write(JSON.stringify({ id: msg.id, result: value }) + "\n"),
        socket,
      ),
    );
    socket.on("data", (b) => parser.push(b));
  });
  const listening = Promise.withResolvers<void>();
  server.listen(pipe, () => listening.resolve());
  await listening.promise;
  return {
    pipe,
    async close() {
      for (const socket of sockets) socket.destroy();
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      await closed.promise;
    },
  };
}
test("bridge auth handshake, multiplexing and close reject pending calls", async () => {
  let releaseSlow: (() => void) | undefined;
  const server = await fake((msg, reply) => {
    if (msg.method === "auth")
      reply({
        authenticated: msg.params.token === "test-token",
        role: "control",
        protocol: 2,
      });
    else if (msg.method === "slow")
      releaseSlow = () => reply("slow");
    else if (msg.method === "fast") {
      reply("fast");
      releaseSlow?.();
    }
  });
  const bridge = new Bridge(server.pipe, "test-token", 500, {
    role: "control",
  });
  try {
    await bridge.connect();
    assert.equal(bridge.role, "control");
    assert.deepEqual(
      await Promise.all([bridge.call("slow"), bridge.call("fast")]),
      ["slow", "fast"],
    );
    const pending = bridge.call("never");
    const rejected = assert.rejects(pending, /closed/);
    bridge.close();
    await rejected;
    assert.equal((bridge as any).pending.size, 0);
  } finally {
    bridge.close();
    await server.close();
  }
});

test("bridge role mismatch and authentication failure reject connect cleanly", async () => {
  const server = await fake((msg, reply) => {
    if (msg.method === "auth")
      reply({
        authenticated: msg.params.token === "control-secret",
        role: msg.params.token === "control-secret" ? "control" : "player",
      });
  });
  const wrongSecret = new Bridge(server.pipe, "wrong", 200);
  const wrongRole = new Bridge(server.pipe, "control-secret", 200, {
    role: "player",
  });
  try {
    await assert.rejects(() => wrongSecret.connect(), /authentication/);
    await assert.rejects(() => wrongRole.connect(), /role mismatch/i);
    assert.equal(wrongSecret.connected, false);
    assert.equal(wrongRole.connected, false);
  } finally {
    wrongSecret.close();
    wrongRole.close();
    await server.close();
  }
});

test("bridge requests carry expiresAt and send best-effort cancel on timeout and abort", async () => {
  // Real socket I/O + real bridge timer integration: server cancel frames are
  // observed via an explicit event signal rather than guessed sleeps.
  const seen: any[] = [];
  let lateReply: ((value: any) => void) | undefined;
  let cancelCount = 0;
  const cancelsDone = Promise.withResolvers<void>();
  const server = await fake((msg, reply) => {
    seen.push(msg);
    if (msg.method === "auth")
      reply({ authenticated: true, role: "player", protocol: 2 });
    else if (msg.method === "hang") lateReply = reply;
    else if (msg.method === "cancel") {
      cancelCount++;
      if (cancelCount === 2) cancelsDone.resolve();
    } else if (msg.method === "ping") reply("pong");
  });
  const bridge = new Bridge(server.pipe, "tok", 500, { role: "player" });
  try {
    await bridge.connect();
    assert.equal(bridge.role, "player");
    await assert.rejects(
      () => bridge.call("hang", { x: 1 }, undefined, 80),
      /timed out/,
    );
    const abort = new AbortController();
    const pending = assert.rejects(
      bridge.call("hang", {}, abort.signal),
      /aborted/,
    );
    abort.abort();
    await pending;
    await cancelsDone.promise;

    const requests = seen.filter((m) => m.method === "hang");
    const cancels = seen.filter((m) => m.method === "cancel");
    assert.equal(requests.length, 2);
    for (const req of requests) {
      assert.equal(typeof req.expiresAt, "number");
      assert.ok(
        req.expiresAt > Date.now() - 1000,
        "expiresAt must be a future epoch ms",
      );
    }
    assert.deepEqual(
      cancels.map((c) => c.params.targetId).sort(),
      requests.map((r) => r.id).sort(),
    );
    assert.ok(cancels.every((c) => c.id < 0));

    // Late reply to an already-cancelled request must not disturb new calls.
    lateReply?.("late");
    assert.equal(await bridge.call("ping"), "pong");
    assert.equal((bridge as any).pending.size, 0);
  } finally {
    bridge.close();
    await server.close();
  }
});

test("bridge malformed frames close the bridge and reject pending calls", async () => {
  const server = await fake((msg, _reply, socket) => {
    if (msg.method === "auth")
      socket.write(JSON.stringify({ id: msg.id, result: { authenticated: true } }) + "\n");
    else socket.write("{not-json}\n");
  });
  const bridge = new Bridge(server.pipe, "tok", 500);
  try {
    await bridge.connect();
    await assert.rejects(() => bridge.call("bad"), /JSON|Unexpected/i);
    assert.equal(bridge.connected, false);
    assert.equal((bridge as any).pending.size, 0);
  } finally {
    bridge.close();
    await server.close();
  }
});

test("bridge connect cancellation rejects without leaking pending state", async () => {
  const bridge = new Bridge("\\\\.\\pipe\\nonexistent-" + randomUUID(), "tok", 300);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => bridge.connect(controller.signal));
  assert.equal(bridge.connected, false);
});

test("player rejects host/cheat calls before they reach the bridge", async () => {
  const calls: string[] = [];
  const bridge = {
    call: async (method: string) => {
      calls.push(method);
      return {};
    },
  } as unknown as Bridge;
  const player = new Player(bridge);
  await assert.rejects(() => player.cmd("mcp exec help"));
  await assert.rejects(() => player.cmd("ls\nwhoami"));
  await assert.rejects(() => player.wait(31));
  await assert.rejects(() => player.mail("read", "-1!"));
  await assert.rejects(() => player.reply("0", "x".repeat(2001)));
  await assert.rejects(() => player.hub("accept", "../../unsafe"));
  await assert.rejects(() => player.hub("read", "../../unsafe"));
  await assert.rejects(() => player.hub("read", "dhs:12"));
  await assert.rejects(() => player.hub("read"));
  await assert.rejects(() => player.hub("finish" as "accept", "listing:0"));
  await assert.rejects(() => player.input("one\ntwo"));
  await assert.rejects(() => player.input([]));
  await assert.rejects(() =>
    player.shell("format" as unknown as "overload"),
  );
  assert.deepEqual(calls, []);
  assert.equal(PLAYER_TOOLS.length, 10);
});

test("hub list/read/accept preserve selected board IDs and use only the benchmark adapter", async () => {
  const calls: unknown[] = [];
  const bridge = {
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return { ok: true };
    },
  } as unknown as Bridge;
  const player = new Player(bridge);
  await player.hub("list");
  await player.hub("read", "listing:0");
  await player.hub("accept", "contract:42");
  assert.deepEqual(calls, [
    { method: "bench.hub", params: { action: "list" } },
    { method: "bench.hub", params: { action: "read", id: "listing:0" } },
    { method: "bench.hub", params: { action: "accept", id: "contract:42" } },
  ]);
});

test("player cmd delegates to bench.command with clamped budget and bridge timeout", async () => {
  const calls: Array<[string, any, AbortSignal | undefined, number | undefined]> = [];
  const bridge = {
    call: async (
      method: string,
      params: any,
      signal?: AbortSignal,
      timeoutMs?: number,
    ) => {
      calls.push([method, params, signal, timeoutMs]);
      if (method !== "bench.command")
        throw new Error(`unexpected bridge method: ${method}`);
      return {
        ...baseScreen(),
        ok: true,
        cmd: params.cmd,
        status: "completed",
        partial: false,
        lines: ["command output"],
        nextSeq: 7,
      };
    },
  } as unknown as Bridge;
  const player = new Player(bridge);
  const controller = new AbortController();
  const result = await player.cmd("help", controller.signal, 50);
  assert.deepEqual(result.lines, ["command output"]);
  assert.equal(result.status, "completed");
  assert.equal(result.cmd, "help");
  assert.equal(calls.length, 1, "Must not poll terminal.history client-side");
  assert.deepEqual(calls[0]![1], { cmd: "help", maxWaitMs: 500 });
  assert.equal(calls[0]![2], controller.signal);
  assert.equal(calls[0]![3], 12500);

  await player.cmd("scan", undefined, 60000);
  assert.deepEqual(calls[1]![1], { cmd: "scan", maxWaitMs: 20000 });
  assert.equal(calls[1]![3], 32000);
});

function baseScreen() {
  return {
    connectedIP: "192.0.2.5",
    connectedName: "node",
    thisComputerIP: "192.0.2.1",
    cwd: "/",
    prompt: "192.0.2.5@> ",
    awaitingInput: false,
    inputLocked: false,
    terminalVisible: true,
    booting: false,
    inputEnabled: true,
    canRunContent: true,
    ending: false,
    ramFree: 100,
    ramTotal: 200,
    trace: null,
    shells: { count: 0, ips: [], entries: [] },
    tutorialPresent: false,
    tutorialCompleteFlag: false,
    proxy: null,
    network: [],
    processes: { count: 0, ramFree: 100, ramTotal: 200, exes: [] },
    terminal: { lines: [], total: 0, seq: 1, clearEpoch: 1 },
  };
}
test("bridge connects over tcp:// loopback endpoint with role auth", async () => {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    const parser = new JsonLines((msg) => {
      if (msg.method === "auth")
        socket.write(JSON.stringify({ id: msg.id, result: { authenticated: msg.params.token === "tok", role: "player" } }) + "\n");
      else
        socket.write(JSON.stringify({ id: msg.id, result: { method: msg.method } }) + "\n");
    });
    socket.on("data", (b) => parser.push(b));
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", () => listening.resolve());
  await listening.promise;
  const addr = server.address() as net.AddressInfo;
  const bridge = new Bridge(`tcp://127.0.0.1:${addr.port}`, "tok", 2000, { role: "player" });
  try {
    await bridge.connect();
    assert.equal(bridge.role, "player");
    assert.deepEqual(await bridge.call("bench.screen"), { method: "bench.screen" });
  } finally {
    bridge.close();
    for (const s of sockets) s.destroy();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});
