import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { agentLoop } from "@earendil-works/pi-agent-core";
import { RUNTIME } from "../src/config.js";
import { JsonLines } from "../src/core/jsonl.js";
import extension from "../extension/hacknet-player.js";

function makeScreen() {
  return {
    connectedIP: "10.0.0.1",
    connectedName: "local",
    thisComputerIP: "10.0.0.1",
    cwd: "/",
    prompt: "10.0.0.1@>",
    awaitingInput: false,
    inputLocked: false,
    terminalVisible: true,
    booting: false,
    inputEnabled: true,
    canRunContent: true,
    ending: false,
    ramFree: 512,
    ramTotal: 512,
    trace: null,
    shells: { count: 0, ips: [], entries: [] },
    tutorialPresent: false,
    tutorialCompleteFlag: true,
    proxy: null,
    network: [],
    processes: { count: 0, ramFree: 512, ramTotal: 512, exes: [] },
    terminal: { lines: ["ready"], total: 1, seq: 1, clearEpoch: 1 },
  };
}

function mockPi() {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Function>();
  let active: string[] = [];
  const pi: any = {
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: () => {},
    on: (event: string, h: Function) => handlers.set(event, h),
    setActiveTools: (names: string[]) => {
      active = [...names];
    },
    getActiveTools: () => active,
    appendEntry: () => {},
  };
  return { pi, tools, handlers };
}

interface BridgeHit {
  method: string;
  detail: string;
}

/**
 * Deterministic fake bridge with NO setTimeout/sleep timers:
 * - non-command methods reply immediately on the socket turn;
 * - `bench.command` replies are held in `held` and released by `pumpIoTurns()`,
 *   tracking max simultaneously unanswered commands (`maxInFlightCommands`).
 *   Sequential execution never exceeds 1 in-flight command even while commands
 *   are deliberately held across IO turns; parallel execution reaches >= 2.
 */
async function startFakeBridge() {
  const sock = path.join(RUNTIME, `par-test-${randomUUID().slice(0, 8)}.sock`);
  await mkdir(RUNTIME, { recursive: true });
  let connections = 0;
  const hits: BridgeHit[] = [];
  const held: Array<() => void> = [];
  let inFlightCommands = 0;
  let maxInFlightCommands = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    const parser = new JsonLines((msg: any) => {
      if (msg.method === "auth") {
        socket.write(JSON.stringify({ id: msg.id, result: { authenticated: true, role: "player", protocol: 2 } }) + "\n");
        return;
      }
      const p = msg.params ?? {};
      const detail = p.cmd ?? p.id ?? (p.action ? String(p.action) : "");
      hits.push({ method: String(msg.method), detail });
      const respond = (result: unknown) => {
        if (!socket.destroyed) socket.write(JSON.stringify({ id: msg.id, result }) + "\n");
      };
      if (msg.method === "bench.command") {
        inFlightCommands++;
        maxInFlightCommands = Math.max(maxInFlightCommands, inFlightCommands);
        held.push(() => {
          inFlightCommands--;
          respond({ ...makeScreen(), ok: true, cmd: p.cmd, status: "completed", partial: false, lines: [`ran ${p.cmd}`], nextSeq: 2 });
        });
      } else if (msg.method === "bench.mail") {
        respond({ ok: true, mails: [{ id: "m1", subject: "First Contact", sender: "Bit", unread: true }] });
      } else if (msg.method === "bench.hub") {
        respond({ ok: true, hubs: [] });
      } else {
        respond(makeScreen());
      }
    });
    socket.on("data", (b) => parser.push(b));
  });
  await new Promise<void>((resolve) => server.listen(sock, () => resolve()));
  const yieldIoTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    sock,
    hits,
    getMaxInFlightCommands: () => maxInFlightCommands,
    getConnections: () => connections,
    async pumpUntil(done: () => boolean) {
      // Yield event-loop IO turns until the awaited loop promise settles;
      // held command replies are released after one full IO turn.
      while (!done()) {
        await yieldIoTurn();
        while (held.length > 0) held.shift()!();
      }
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function toolCallMessage(calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>) {
  return {
    role: "assistant",
    content: calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.arguments })),
    api: "openai-completions",
    provider: "bench",
    model: "fake-ds",
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

function textStopMessage(text = "DONE") {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "bench",
    model: "fake-ds",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function fakeStreamFn(responses: unknown[], seenLlmMessages: unknown[][]) {
  let idx = 0;
  return async (_model: unknown, context: { messages: unknown[] }) => {
    seenLlmMessages.push(context.messages.map((m) => structuredClone(m)));
    const msg = responses[Math.min(idx++, responses.length - 1)] as Record<string, unknown>;
    return {
      result: async () => msg,
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: { ...msg, content: [] } };
        yield { type: "done", reason: msg.stopReason, message: msg };
      },
    };
  };
}

function startLoopRun(tools: any[], batch: Array<{ id: string; name: string; arguments: Record<string, unknown> }>) {
  const seenLlmMessages: unknown[][] = [];
  const streamFn = fakeStreamFn([toolCallMessage(batch), textStopMessage()], seenLlmMessages);
  const context: any = {
    systemPrompt: "test",
    messages: [],
    tools: batch.map((c) => {
      const tool = tools.find((t: any) => t.name === c.name);
      assert.ok(tool, `extension tool ${c.name} must be registered`);
      return tool;
    }),
  };
  const config: any = {
    model: {
      id: "fake-ds",
      name: "fake-ds",
      provider: "bench",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:9/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
      maxTokens: 2048,
    },
    convertToLlm: (msgs: unknown[]) => msgs,
  };
  let settled = false;
  const stream = (agentLoop as any)(
    [{ role: "user", content: [{ type: "text", text: "go" }], timestamp: Date.now() }],
    context,
    config,
    undefined,
    streamFn,
  );
  const done = (async () => {
    for await (const _ev of stream) {
      // drain agent events
    }
    await stream.result();
    settled = true;
  })();
  return { done, isDone: () => settled, seen: seenLlmMessages };
}

async function withBridgeEnv(sock: string, fn: () => Promise<void>) {
  const prevPipe = process.env.HACKINGBENCH_PIPE;
  const prevToken = process.env.HACKINGBENCH_PIPE_TOKEN;
  process.env.HACKINGBENCH_PIPE = sock;
  process.env.HACKINGBENCH_PIPE_TOKEN = "player-test-token";
  try {
    await fn();
  } finally {
    if (prevPipe === undefined) delete process.env.HACKINGBENCH_PIPE;
    else process.env.HACKINGBENCH_PIPE = prevPipe;
    if (prevToken === undefined) delete process.env.HACKINGBENCH_PIPE_TOKEN;
    else process.env.HACKINGBENCH_PIPE_TOKEN = prevToken;
  }
}

test("player extension marks only pairwise-safe read-only/mail tools parallel and keeps shared-state tools sequential", () => {
  const m = mockPi();
  extension(m.pi);
  const parallel = ["hn_screen", "hn_wait", "hn_mail"];
  const sequential = ["hn_cmd", "hn_input", "hn_hub", "hn_shell", "hn_reply", "hn_tutorial", "hn_give_up"];
  for (const name of parallel) assert.equal(m.tools.get(name)?.executionMode, "parallel", `${name} should be parallel`);
  for (const name of sequential) assert.equal(m.tools.get(name)?.executionMode, "sequential", `${name} must stay sequential`);
  assert.equal(m.tools.has("hn_screenshot"), false, "hn_screenshot absent in text mode");

  // Image mode adds hn_screenshot as parallel too.
  const prevImg = process.env.HACKINGBENCH_IMAGES;
  process.env.HACKINGBENCH_IMAGES = "1";
  try {
    const mi = mockPi();
    extension(mi.pi);
    assert.equal(mi.tools.get("hn_screenshot")?.executionMode, "parallel");
  } finally {
    if (prevImg === undefined) delete process.env.HACKINGBENCH_IMAGES;
    else process.env.HACKINGBENCH_IMAGES = prevImg;
  }
});

test("real pi agentLoop runs pure parallel batch concurrently and packs all results into ONE follow-up LLM request", async () => {
  const fake = await startFakeBridge();
  try {
    await withBridgeEnv(fake.sock, async () => {
      const m = mockPi();
      extension(m.pi);
      // Real platform clock is intentional here: hn_wait IS a real-timer tool and we
      // assert causal event order at the bridge rather than wall-clock thresholds.
      // Batch order puts the 0.35s timers FIRST; if pi/extension serialized them,
      // bench.mail would only reach the bridge AFTER ~0.7s of timer waits.
      const run = startLoopRun([...m.tools.values()], [
        { id: "w1", name: "hn_wait", arguments: { seconds: 0.35 } },
        { id: "w2", name: "hn_wait", arguments: { seconds: 0.35 } },
        { id: "m1", name: "hn_mail", arguments: { action: "list" } },
      ]);
      await fake.pumpUntil(run.isDone);
      await run.done;

      assert.equal(run.seen.length, 2, "model called twice (initial + ONE follow-up carrying all 3 tool results), not 4");
      const followupResults = run.seen[1]!.filter((m: any) => m.role === "toolResult");
      assert.equal(followupResults.length, 3);
      assert.deepEqual(followupResults.map((m: any) => m.toolCallId), ["w1", "w2", "m1"]);

      assert.equal(fake.getConnections(), 1, "all concurrent tools must share a single Bridge connection");
      assert.equal(fake.hits[0]!.method, "bench.mail", `bench.mail must reach bridge before hn_wait timers fire, got ${JSON.stringify(fake.hits.map((h) => h.method))}`);
      const screenIndices = fake.hits.map((h, i) => (h.method === "bench.screen" ? i : -1)).filter((i) => i >= 0);
      assert.equal(screenIndices.length, 2, "each parallel hn_wait returns one screen snapshot after its timer");
      m.handlers.get("session_shutdown")!();
    });
  } finally {
    await fake.close();
  }
});

test("real pi agentLoop keeps mixed batch with hn_cmd strictly sequential on one terminal, still using 1 follow-up LLM call", async () => {
  const fake = await startFakeBridge();
  try {
    await withBridgeEnv(fake.sock, async () => {
      const m = mockPi();
      extension(m.pi);
      const run = startLoopRun([...m.tools.values()], [
        { id: "c1", name: "hn_cmd", arguments: { cmd: "ls /first" } },
        { id: "c2", name: "hn_cmd", arguments: { cmd: "ls /second" } },
        { id: "m1", name: "hn_mail", arguments: { action: "list" } },
        { id: "h1", name: "hn_hub", arguments: { action: "list" } },
      ]);
      await fake.pumpUntil(run.isDone);
      await run.done;

      assert.equal(run.seen.length, 2, "mixed batch also consolidates into ONE follow-up LLM request");
      const toolResults = run.seen[1]!.filter((m: any) => m.role === "toolResult");
      assert.deepEqual(toolResults.map((m: any) => m.toolCallId), ["c1", "c2", "m1", "h1"]);

      assert.equal(fake.getMaxInFlightCommands(), 1, "no two bench.command requests may overlap on the shared terminal");
      assert.deepEqual(
        fake.hits.map((h) => `${h.method}:${h.detail}`),
        [
          "bench.command:ls /first",
          "bench.command:ls /second",
          "bench.mail:list",
          "bench.hub:list",
        ],
        "bridge must receive every call in exact model-emitted order",
      );
      assert.equal(fake.getConnections(), 1);
      m.handlers.get("session_shutdown")!();
    });
  } finally {
    await fake.close();
  }
});

test("cold-start concurrent parallel tool calls single-flight onto one socket and shutdown blocks reconnect", async () => {
  const fake = await startFakeBridge();
  try {
    await withBridgeEnv(fake.sock, async () => {
      const m = mockPi();
      extension(m.pi);
      const results = await Promise.all([
        m.tools.get("hn_screen").execute("s1", {}),
        m.tools.get("hn_mail").execute("m1", { action: "list" }),
        m.tools.get("hn_wait").execute("w1", { seconds: 0.1 }),
        m.tools.get("hn_screen").execute("s2", {}),
        m.tools.get("hn_screen").execute("s3", {}),
      ]);
      assert.equal(results.length, 5);
      assert.equal(fake.getConnections(), 1, "5 simultaneous cold calls must share one single-flight lazy connect");
      m.handlers.get("session_shutdown")!();
      await assert.rejects(() => m.tools.get("hn_screen").execute("s4", {}), /Session is shutting down/);
      assert.equal(fake.getConnections(), 1, "must not open new socket after shutdown");
    });
  } finally {
    await fake.close();
  }
});
