import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { EventEmitter } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { defaults, RUNTIME } from "../src/config.js";
import { findExecutable } from "../src/environment.js";
import { Bridge } from "../src/game/bridge.js";
import { JsonLines } from "../src/core/jsonl.js";
import { RunController } from "../src/runner.js";
import type { RunResult } from "../src/core/benchmark.js";
import { BENCHMARK_GOAL } from "../src/core/benchmark.js";
import { summarizeResults } from "../src/report.js";
import { PLAYER_TOOLS } from "../src/core/safety.js";
import {
  PLAYER_BRIDGE_METHODS,
  type PlayerScreenView,
} from "../src/game/protocol.js";

/**
 * End-to-end closed-loop integration smoke WITHOUT game GUI or real API.
 * Uses REAL RunController, REAL pi preflight, REAL player pi RPC child process,
 * REAL hacknet-player.ts extension and REAL Bridge socket client, connected to
 * a local fake v2 game pipe server (enforcing role ACL) and fake model HTTP SSE
 * server. Exercises three full-lifecycle scenarios end to end.
 */

interface ChatMessageLike {
  role?: string;
  content?: unknown;
}
interface ToolSpecLike {
  function?: { name?: string };
  name?: string;
}

function baseScreen(): PlayerScreenView {
  return {
    connectedIP: "192.0.2.10",
    connectedName: "E2E-Node",
    thisComputerIP: "192.0.2.10",
    cwd: "/",
    prompt: "192.0.2.10@> ",
    awaitingInput: false,
    inputLocked: false,
    terminalVisible: true,
    booting: false,
    inputEnabled: true,
    canRunContent: true,
    ending: false,
    ramFree: 128,
    ramTotal: 128,
    trace: null,
    shells: { count: 0, ips: [], entries: [] },
    tutorialPresent: false,
    tutorialCompleteFlag: false,
    proxy: null,
    network: [{ name: "E2E-Node", ip: "192.0.2.10", connected: true }],
    processes: { count: 0, ramFree: 128, ramTotal: 128, exes: [] },
    terminal: { lines: ["E2E terminal ready"], total: 1, seq: 1, clearEpoch: 1 },
  };
}

const sseChunk = (
  choices: unknown[],
  extra: Record<string, unknown> = {},
): string =>
  `data: ${JSON.stringify({
    id: "chat-e2e",
    object: "chat.completion.chunk",
    created: 1,
    model: "e2e-local",
    choices,
    ...extra,
  })}\n\n`;

async function runScenario(mode: "victory" | "game_over" | "pause_resume") {
  const pi = await findExecutable("pi");
  if (!pi) throw new Error("Project pi executable not found in node_modules/.bin.");
  const playerToken = `e2e-player-${randomUUID()}`;
  const controlToken = `e2e-control-${randomUUID()}`;

  const state = {
    runDirFromStart: "",
    commandCount: 0,
    judgeCalls: 0,
    controlAuths: 0,
    playerAuths: 0,
    playerForbiddenAttempts: 0,
    judgeFromPlayer: 0,
    sawToolResultFromBridge: false,
    resumePromptSeenWithHistory: false,
    failModel: false,
    outageTurnReached: false,
    outageRequests: 0,
    modelError: undefined as Error | undefined,
    gameOverMarkerArmed: false,
    fakeGameClosed: false,
  };

  // --- Fake model server ---
  const model = http.createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, "Bearer e2e-model-key");
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body) as {
        tools?: ToolSpecLike[];
        messages?: ChatMessageLike[];
      };
      const tools = Array.isArray(payload.tools) ? payload.tools : [];
      const messages = Array.isArray(payload.messages) ? payload.messages : [];

      if (tools.length === 0) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(sseChunk([{ index: 0, delta: { role: "assistant", content: "READY" }, finish_reason: null }]));
        res.write(sseChunk([{ index: 0, delta: {}, finish_reason: "stop" }], {
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }));
        res.end("data: [DONE]\n\n");
        return;
      }

      const toolNames = tools.map((t) => t?.function?.name ?? t?.name);
      assert.deepEqual([...toolNames].sort(), [...PLAYER_TOOLS].sort());

      const toolMsgs = messages.filter((m) => m?.role === "tool");
      if (
        toolMsgs.some(
          (m) =>
            typeof m.content === "string" &&
            m.content.includes("E2E_HELP_OUTPUT_MARKER"),
        )
      ) {
        state.sawToolResultFromBridge = true;
      }

      const wantsResume = JSON.stringify(messages).includes("resumed this same attempt");
      if (wantsResume && state.sawToolResultFromBridge && state.failModel === false) {
        state.resumePromptSeenWithHistory = true;
      }

      const respond503 = () => {
        state.outageRequests++;
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "temporary fake outage", type: "server_error" } }));
      };

      if (mode === "pause_resume") {
        if (state.outageTurnReached && state.failModel) {
          respond503();
          return;
        }
        if (state.sawToolResultFromBridge && !state.outageTurnReached) {
          state.outageTurnReached = true;
          state.failModel = true;
          respond503();
          return;
        }
      }

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (!state.sawToolResultFromBridge) {
        res.write(sseChunk([
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call-e2e-help",
                  type: "function",
                  function: { name: "hn_cmd", arguments: JSON.stringify({ cmd: "help" }) },
                },
              ],
            },
            finish_reason: null,
          },
        ]));
        res.write(sseChunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }], {
          usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
        }));
      } else {
        res.write(sseChunk([
          { index: 0, delta: { role: "assistant", content: "Waiting on game objective state." }, finish_reason: null },
        ]));
        res.write(sseChunk([{ index: 0, delta: {}, finish_reason: "stop" }], {
          usage: { prompt_tokens: 50, completion_tokens: 4, total_tokens: 54 },
        }));
      }
      res.end("data: [DONE]\n\n");
    } catch (e) {
      state.modelError = e as Error;
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "fake model assertion failed" } }));
    }
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  const modelPort = (model.address() as net.AddressInfo).port;

  // --- Fake game pipe server ---
  await mkdir(RUNTIME, { recursive: true });
  const pipe =
    process.platform === "win32"
      ? `\\\\.\\pipe\\hnb-e2e-${randomUUID()}`
      : path.join(RUNTIME, `e2e-${randomUUID()}.sock`);
  const sockets = new Set<net.Socket>();
  const gameServer = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let role: "player" | "control" | undefined;
    const reply = (id: number, result: unknown) =>
      socket.write(JSON.stringify({ id, result }) + "\n");
    const fail = (id: number, code: number, message: string) =>
      socket.write(JSON.stringify({ id, error: { code, message } }) + "\n");

    const parser = new JsonLines((msg) => {
      if (msg.method === "auth") {
        if (msg.params?.token === controlToken) {
          role = "control";
          state.controlAuths++;
        } else if (msg.params?.token === playerToken) {
          role = "player";
          state.playerAuths++;
        } else {
          fail(msg.id, 401, "unauthorized");
          return;
        }
        reply(msg.id, { ok: true, authenticated: true, role, protocol: 2 });
        return;
      }
      if (!role) {
        fail(msg.id, 401, "unauthorized");
        return;
      }
      if (msg.method === "cancel") {
        reply(msg.id, { cancelled: true });
        return;
      }
      const isPlayerMethod = PLAYER_BRIDGE_METHODS.includes(msg.method);
      const isControlOnly = ["bench.judge", "menu.status", "menu.start_vanilla"].includes(msg.method);
      if (role === "player" && !isPlayerMethod) {
        state.playerForbiddenAttempts++;
        if (msg.method === "bench.judge") state.judgeFromPlayer++;
        fail(msg.id, 403, "Forbidden for role player");
        return;
      }
      if (!isPlayerMethod && !isControlOnly) {
        fail(msg.id, 404, "unknown method");
        return;
      }

      if (msg.method === "menu.status")
        reply(msg.id, {
          phase: "menu",
          saveRoot: path.join(state.runDirFromStart, "documents"),
          isolated: true,
          remoteStorage: false,
        });
      else if (msg.method === "bench.judge") {
        state.judgeCalls++;
        const completed =
          mode === "victory"
            ? state.commandCount >= 1 && state.sawToolResultFromBridge
            : mode === "pause_resume"
              ? state.resumePromptSeenWithHistory
              : false;
        const judge: Record<string, unknown> = {
          completed,
          victory: completed,
          endingActive: false,
          gameOver: false,
          milestones: {
            tutorialDone: true,
            missionsFinished: completed ? 2 : 4,
            victory: completed,
          },
          gameTimeMs: 10_000 + state.judgeCalls * 100,
          saveRoot: path.join(state.runDirFromStart, "documents", "MyDocuments", "Accounts"),
        };
        if (completed) judge.victoryGameTimeMs = 10_800;
        reply(msg.id, judge);
      } else if (msg.method === "bench.screen") reply(msg.id, baseScreen());
      else if (msg.method === "bench.command") {
        assert.equal(msg.params?.cmd, "help");
        state.commandCount++;
        reply(msg.id, {
          ...baseScreen(),
          ok: true,
          cmd: "help",
          status: "completed",
          partial: false,
          lines: ["E2E_HELP_OUTPUT_MARKER connect scan probe"],
          nextSeq: 3,
        });
      } else fail(msg.id, 500, "Unexpected method in E2E: " + msg.method);
    });
    socket.on("data", (b) => {
      try {
        parser.push(b);
      } catch {
        socket.destroy();
      }
    });
  });
  await new Promise<void>((resolve) => gameServer.listen(pipe, resolve));

  const tempRuntime = path.join(RUNTIME, `e2e-runtime-${mode}-${randomUUID()}`);
  const config = {
    ...defaults(),
    api: "openai-completions" as const,
    baseUrl: `http://127.0.0.1:${modelPort}/v1`,
    model: "e2e-local",
    thinking: "off" as const,
    knowledge: "L1" as const,
    observation: "text" as const,
  };

  const fake = Object.assign(new EventEmitter(), {
    token: controlToken,
    playerToken,
    pipe,
    pid: undefined as number | undefined,
    bridge: undefined as Bridge | undefined,
    async start(runDir: string, _window: unknown, signal?: AbortSignal) {
      state.runDirFromStart = runDir;
      const controlBridge = new Bridge(pipe, controlToken, 8000, { role: "control" });
      await controlBridge.connect(signal);
      fake.bridge = controlBridge;
      return baseScreen();
    },
    async close() {
      state.fakeGameClosed = true;
      fake.bridge?.close();
      fake.bridge = undefined;
    },
  });

  const controller = new RunController({
    runtimeDir: tempRuntime,
    inspectFn: async () => ({
      platform: process.platform,
      runtime: "Bun E2E fixture",
      pi: pi!,
      piVersion: "1.12.0",
      gameSource: "fixture",
      dlc: true,
      prepared: true,
      problems: [],
    }),
    prepareGameFn: async () => undefined,
    createGameSession: () => fake as never,
  });

  const timeoutGuard = setTimeout(() => controller.stop(), 90_000);
  try {
    let resultPromise = controller.run(config, "e2e-model-key", false);

    if (mode === "game_over") {
      // Wait until agent is actively running and first tool roundtrip happened,
      // then write trace game-over marker and fire game process fault (exactly
      // what Pathfinder PreventSkippingETAS + GameSession exit handler do).
      const runStartedAt = performance.now();
      while (!state.sawToolResultFromBridge && performance.now() - runStartedAt < 30_000)
        await delay(50);
      assert.equal(state.sawToolResultFromBridge, true, "Agent did not run tool before game_over scenario.");
      // Allow at least one judge sample (baseline milestones) before trace exit.
      const judgeStart = performance.now();
      while (state.judgeCalls < 1 && performance.now() - judgeStart < 10_000)
        await delay(50);
      await writeFile(
        path.join(state.runDirFromStart, "game-over.json"),
        JSON.stringify({
          version: 1,
          reason: "traced",
          at: new Date().toISOString(),
          gameTimeMs: 12_345,
        }),
      );
      fake.emit("fault", new Error("Benchmark game exited (code=0, signal=null)."));
    }

    if (mode === "pause_resume") {
      const startedWait = performance.now();
      while (controller.snapshot.phase !== "PAUSED" && performance.now() - startedWait < 45_000)
        await delay(50);
      assert.equal(controller.snapshot.phase, "PAUSED", "Runner did not enter PAUSED after 503 retry exhaustion.");
      assert.equal(controller.paused, true);
      const requestsAtPause = state.outageRequests;
      await delay(400);
      assert.equal(
        state.outageRequests,
        requestsAtPause,
        "Paused session must not issue further model requests.",
      );
      state.failModel = false;
      await controller.resume();
    }

    const result: RunResult = await resultPromise;
    if (state.modelError) throw state.modelError;

    assert.equal(state.fakeGameClosed, true, "Owned game session was not closed.");
    assert.equal(state.judgeFromPlayer, 0, "Player must never call bench.judge.");
    assert.equal(state.playerForbiddenAttempts, 0, "Player made forbidden bridge calls.");

    const runDir = path.join(tempRuntime, "runs", result.runId);
    const savedResult = JSON.parse(await readFile(path.join(runDir, "result.json"), "utf8"));
    assert.equal(savedResult.status, result.status);
    const jsonl = (await readFile(path.join(tempRuntime, "results.jsonl"), "utf8")).trim().split("\n");
    assert.equal(jsonl.length, 1, "Exactly one started attempt recorded in results.jsonl.");

    if (mode === "victory") {
      assert.equal(result.status, "success", `Expected success: ${result.error}`);
      assert.equal(result.score, 1);
      assert.equal(result.milestones.victory, true);
      assert.equal(result.error, undefined);
      assert.equal(result.goal, BENCHMARK_GOAL);
      assert.equal(state.sawToolResultFromBridge, true);
      assert.equal(state.playerAuths, 1);
      assert.equal(state.controlAuths, 1);

      // Player token cannot call privileged judge method even when using Bridge directly.
      const rogue = new Bridge(pipe, playerToken, 3000, { role: "player" });
      try {
        await rogue.connect();
        await assert.rejects(() => rogue.call("bench.judge", {}), /403|Forbidden/);
      } finally {
        rogue.close();
      }
      console.log(`PASS scenario [victory]: real tool roundtrip + dual-token ACL + victory latch -> score=1 (${Math.round(result.wallMs)}ms active wall).`);
    } else if (mode === "game_over") {
      assert.equal(result.status, "game_over", `Expected game_over, got ${result.status}: ${result.error}`);
      assert.equal(result.gameOverReason, "traced");
      assert.equal(result.error, undefined);
      assert.ok(result.score > 0 && result.score < 1, `Expected partial milestone score, got ${result.score}`);
      // Report denominator must include this game_over (1 success + 1 traced loss = 50%).
      const summary = summarizeResults([
        result,
        { ...result, runId: "synthetic-success", status: "success", score: 1 },
      ]);
      assert.match(summary, /\| 2 \| 50\.0% /, `game_over missing from pass-rate denominator:\n${summary}`);
      console.log(`PASS scenario [game_over]: trace marker + game exit -> status=game_over, reason=traced, partial score=${result.score}, pass-rate denominator includes loss.`);
    } else {
      assert.equal(result.status, "success", `Expected resumed success, got ${result.status}: ${result.error}`);
      assert.equal(state.resumePromptSeenWithHistory, true, "Resume prompt not sent with prior tool history in same session.");
      assert.equal(state.commandCount, 1, "Completed tool must not be replayed after resume.");
      assert.equal(result.providerPauses, 1);
      assert.ok((result.providerPauseMs ?? 0) >= 300, "Pause duration did not include operator pause window.");
      console.log(`PASS scenario [pause_resume]: real 503 retry exhaustion -> PAUSED (0 requests while paused) -> resume() same session without tool replay -> victory.`);
    }
  } finally {
    clearTimeout(timeoutGuard);
    await fake.close();
    await rm(tempRuntime, { recursive: true, force: true }).catch(() => {});
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => gameServer.close(() => resolve()));
    await new Promise<void>((resolve) => model.close(() => resolve()));
  }
}

await runScenario("victory");
await runScenario("game_over");
await runScenario("pause_resume");
console.log(
  "ALL E2E SCENARIOS PASSED — real RunController + real pi RPC & extension + real Bridge sockets + dual-token ACL + game_over/victory/pause-resume lifecycles. No game GUI or real API used.",
);
