import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { EventEmitter } from "node:events";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { defaults, RUNTIME } from "../src/config.js";
import { findExecutable } from "../src/environment.js";
import { Bridge } from "../src/game/bridge.js";
import { JsonLines } from "../src/core/jsonl.js";
import { RunController } from "../src/runner.js";
import type { RunResult } from "../src/core/benchmark.js";
import { BENCHMARK_GOAL } from "../src/core/benchmark.js";
import { PLAYER_TOOLS } from "../src/core/safety.js";
import { buildMatrixPlan } from "../src/core/matrix.js";
import { runMatrix } from "../src/core/matrix-runner.js";
import { PLAYER_BRIDGE_METHODS, type PlayerScreenView } from "../src/game/protocol.js";

/**
 * Real pi (1.12.0) matrix smoke WITHOUT game GUI or real API:
 * Real RunController + real preflight pi + real player pi RPC child + real
 * hacknet-player.ts extension + real Bridge socket client on every attempt,
 * against a local fake model SSE server and per-attempt fake dual-token pipes.
 */

interface ChatMessageLike {
  role?: string;
  content?: unknown;
}
interface ToolSpecLike {
  function?: { name?: string };
  name?: string;
}
interface FakeLocal {
  runDir: string;
  cmdCount: number;
  sawToolResult: boolean;
  closed: boolean;
}

function baseScreen(): PlayerScreenView {
  return {
    connectedIP: "192.0.2.20",
    connectedName: "Matrix-Node",
    thisComputerIP: "192.0.2.20",
    cwd: "/",
    prompt: "192.0.2.20@> ",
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
    network: [{ name: "Matrix-Node", ip: "192.0.2.20", connected: true }],
    processes: { count: 0, ramFree: 128, ramTotal: 128, exes: [] },
    terminal: { lines: ["Matrix terminal ready"], total: 1, seq: 1, clearEpoch: 1 },
  };
}

const sseChunk = (choices: unknown[], extra: Record<string, unknown> = {}): string =>
  `data: ${JSON.stringify({
    id: "chat-matrix-smoke",
    object: "chat.completion.chunk",
    created: 1,
    model: "e2e-local",
    choices,
    ...extra,
  })}\n\n`;

async function exists(p: string): Promise<boolean> {
  try { await access(p); return true; } catch { return false; }
}

async function main() {
  const pi = await findExecutable("pi");
  if (!pi) throw new Error("Project pi executable not found in node_modules/.bin.");

  const tempRuntime = path.join(RUNTIME, `matrix-smoke-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  await mkdir(tempRuntime, { recursive: true });
  const globalResultsFile = path.join(tempRuntime, "results.jsonl");

  const state = {
    activeMode: "win" as "win" | "mix-pause-go",
    outageActive: false,
    outageRequests: 0,
    resumePromptSeenWithHistory: false,
    playerForbiddenAttempts: 0,
    judgeFromPlayer: 0,
    highReasoningOnWire: 0,
    offReasoningOnWire: 0,
    modelError: undefined as Error | undefined,
  };
  let currentLocal: FakeLocal | undefined;

  function makeFakeGame(mode: "win" | "mix-pause-go") {
    const controlToken = `mx-ctrl-${Math.random().toString(36).slice(2)}${Date.now()}`;
    const playerToken = `mx-play-${Math.random().toString(36).slice(2)}`;
    const pipe = path.join(os.tmpdir(), `hnb-mx-${Math.random().toString(36).slice(2, 10)}.sock`);
    const local: FakeLocal = {
      runDir: "",
      cmdCount: 0,
      sawToolResult: false,
      closed: false,
    };
    const sockets = new Set<net.Socket>();
    let server: net.Server | undefined;
    let bridgeRef: Bridge | undefined;
    let traceTimer: NodeJS.Timeout | undefined;

    const fake = Object.assign(new EventEmitter(), {
      token: controlToken,
      playerToken,
      pipe,
      pid: undefined as number | undefined,
      bridge: undefined as Bridge | undefined,
      async start(runDir: string, _w: unknown, signal?: AbortSignal) {
        local.runDir = runDir;
        currentLocal = local;
        state.activeMode = mode;
        state.outageActive = false;

        server = net.createServer((socket) => {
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
              if (msg.params?.token === controlToken) role = "control";
              else if (msg.params?.token === playerToken) role = "player";
              else { fail(msg.id, 401, "unauthorized"); return; }
              reply(msg.id, { ok: true, authenticated: true, role, protocol: 2 });
              return;
            }
            if (!role) { fail(msg.id, 401, "unauthorized"); return; }
            if (msg.method === "cancel") { reply(msg.id, { cancelled: true }); return; }
            const isPlayerMethod = PLAYER_BRIDGE_METHODS.includes(msg.method);
            const isControlOnly = ["bench.judge", "menu.status", "menu.start_vanilla"].includes(msg.method);
            if (role === "player" && !isPlayerMethod) {
              state.playerForbiddenAttempts++;
              if (msg.method === "bench.judge") state.judgeFromPlayer++;
              fail(msg.id, 403, "Forbidden for role player");
              return;
            }
            if (!isPlayerMethod && !isControlOnly) { fail(msg.id, 404, "unknown method"); return; }

            if (msg.method === "menu.status")
              reply(msg.id, { phase: "menu", saveRoot: path.join(local.runDir, "documents"), isolated: true, remoteStorage: false });
            else if (msg.method === "bench.judge") {
              const completed =
                mode === "win" && local.cmdCount >= 1 && local.sawToolResult;
              reply(msg.id, {
                completed,
                victory: completed,
                endingActive: false,
                gameOver: false,
                milestones: {
                  tutorialDone: true,
                  missionsFinished: completed ? 2 : 3,
                  victory: completed,
                },
                gameTimeMs: 10_000,
                saveRoot: path.join(local.runDir, "documents", "MyDocuments", "Accounts"),
              });
            } else if (msg.method === "bench.screen") reply(msg.id, baseScreen());
            else if (msg.method === "bench.command") {
              local.cmdCount++;
              reply(msg.id, {
                ...baseScreen(),
                ok: true,
                cmd: String(msg.params?.cmd ?? "help"),
                status: "completed",
                partial: false,
                lines: ["E2E_HELP_OUTPUT_MARKER connect scan probe"],
                nextSeq: 3,
              });
            } else fail(msg.id, 500, "Unexpected method: " + msg.method);
          });
          socket.on("data", (b) => {
            try { parser.push(b); } catch { socket.destroy(); }
          });
        });
        await new Promise<void>((resolve) => server!.listen(pipe, resolve));
        bridgeRef = new Bridge(pipe, controlToken, 8000, { role: "control" });
        await bridgeRef.connect(signal);
        fake.bridge = bridgeRef;

        if (mode === "mix-pause-go") {
          traceTimer = setInterval(() => {
            if (
              state.activeMode === "mix-pause-go" &&
              state.resumePromptSeenWithHistory &&
              !state.outageActive &&
              !local.closed
            ) {
              clearInterval(traceTimer!);
              void (async () => {
                await writeFile(
                  path.join(local.runDir, "game-over.json"),
                  JSON.stringify({
                    version: 1,
                    reason: "traced",
                    at: new Date().toISOString(),
                    gameTimeMs: 12_345,
                  }),
                );
                fake.emit("fault", new Error("Benchmark game exited (trace)."));
              })();
            }
          }, 50);
          traceTimer.unref();
        }
        return baseScreen();
      },
      async close() {
        local.closed = true;
        if (traceTimer) clearInterval(traceTimer);
        bridgeRef?.close();
        fake.bridge = undefined;
        for (const s of sockets) s.destroy();
        if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
        await rm(pipe, { force: true }).catch(() => undefined);
      },
    });
    return { fake, local };
  }

  // Fake model server.
  const model = http.createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, "Bearer mx-e2e-key");
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body) as {
        model?: string;
        reasoning_effort?: unknown;
        tools?: ToolSpecLike[];
        messages?: ChatMessageLike[];
      };
      if (payload.model === "m-e2e-high" && payload.reasoning_effort === "high")
        state.highReasoningOnWire++;
      if (payload.model === "m-e2e-off" && payload.reasoning_effort !== undefined)
        state.offReasoningOnWire++;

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

      assert.deepEqual(
        tools.map((t) => t?.function?.name ?? t?.name).sort(),
        [...PLAYER_TOOLS].sort(),
      );

      const toolMsgs = messages.filter((m) => m?.role === "tool");
      const hasPriorToolResult = toolMsgs.some(
        (m) => typeof m.content === "string" && m.content.includes("E2E_HELP_OUTPUT_MARKER"),
      );
      if (hasPriorToolResult && currentLocal) currentLocal.sawToolResult = true;

      const wantsResume = JSON.stringify(messages).includes("resumed this same attempt");
      if (wantsResume && hasPriorToolResult) {
        state.resumePromptSeenWithHistory = true;
        state.outageActive = false; // Provider recovers on the real resume request.
      }

      const respond503 = () => {
        state.outageRequests++;
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "matrix fake 503 outage", type: "server_error" } }));
      };

      if (state.activeMode === "mix-pause-go" && !state.resumePromptSeenWithHistory) {
        if (state.outageActive) { respond503(); return; }
        if (hasPriorToolResult && state.outageRequests === 0) {
          state.outageActive = true;
          respond503();
          return;
        }
      }

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (!hasPriorToolResult) {
        res.write(sseChunk([
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [{
                index: 0, id: "call-mx-help", type: "function",
                function: { name: "hn_cmd", arguments: JSON.stringify({ cmd: "help" }) },
              }],
            },
            finish_reason: null,
          },
        ]));
        res.write(sseChunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }], {
          usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
        }));
      } else {
        res.write(sseChunk([
          { index: 0, delta: { role: "assistant", content: "Continuing after response." }, finish_reason: null },
        ]));
        res.write(sseChunk([{ index: 0, delta: {}, finish_reason: "stop" }], {
          usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 },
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

  const baseConfig = {
    ...defaults(),
    api: "openai-completions" as const,
    baseUrl: `http://127.0.0.1:${modelPort}/v1`,
    model: "m-e2e-high",
    thinking: "off" as const,
    knowledge: "L1" as const,
    observation: "text" as const,
  };

  const specJson = {
    name: "pi-e2e-matrix",
    repeats: 1,
    infraRetries: 0,
    pausePolicy: { maxAutoResumes: 2, backoffMs: [50] },
    kValues: [1, 2],
    pricing: { inputPerMillion: 1, outputPerMillion: 4, currency: "USD" },
    defaults: { baseUrl: baseConfig.baseUrl, api: "openai-completions" },
    cells: [
      { id: "high-win", model: "m-e2e-high", thinking: "high", repeat: 2 },
      { id: "off-mix", model: "m-e2e-off", thinking: "off", knowledge: "L0", repeat: 2 },
    ],
  };
  const plan = buildMatrixPlan(specJson, baseConfig);

  // Multi-pass round-robin with infraRetries=0:
  // pass 1: high-win#1 (win), off-mix#1 (mix-pause-go); pass 2: high-win#2 (win), off-mix#2 (win).
  const attemptModes: Array<"win" | "mix-pause-go"> = ["win", "mix-pause-go", "win", "win"];
  const locals: FakeLocal[] = [];
  let creationIdx = 0;

  try {
    const out = await runMatrix(
      plan,
      {
        onProgress: (ev) => {
          console.log(
            `[matrix-smoke] ${ev.completedLogical}/${ev.totalLogical} ${ev.slotId}#${ev.repeat} -> ${ev.result.status}${ev.result.gameOverReason ? ` (${ev.result.gameOverReason})` : ""}`,
          );
        },
      },
      {
        runtimeDir: tempRuntime,
        keyForConfig: async () => "mx-e2e-key",
        createRunner: (ctx) => {
          const mode = attemptModes[creationIdx++]!;
          const { fake, local } = makeFakeGame(mode);
          locals.push(local);
          return new RunController({
            runtimeDir: tempRuntime,
            resultsFile: ctx.resultsFile,
            inspectFn: async () => ({
              platform: process.platform,
              runtime: "Bun matrix smoke",
              pi: pi!,
              piVersion: "1.12.0",
              gameSource: "fixture",
              dlc: true,
              prepared: true,
              problems: [],
            }),
            prepareGameFn: async () => undefined,
            createGameSession: () => fake as never,
            judgeIntervalMs: 200,
          });
        },
      },
    );

    if (state.modelError) throw state.modelError;
    assert.equal(creationIdx, 4, "Expected exactly 4 attempt runners created");
    assert.equal(state.playerForbiddenAttempts, 0);
    assert.equal(state.judgeFromPlayer, 0);
    assert.ok(state.highReasoningOnWire > 0, "high-thinking cell must send reasoning_effort=high on wire");
    assert.equal(state.offReasoningOnWire, 0, "off/non-reasoning cell must not send reasoning_effort");

    assert.equal(out.state, "completed", `Expected completed matrix, got ${out.state}`);
    assert.equal(out.summary.completedLogical, 4);
    assert.equal(out.summary.totalLogical, 4);
    assert.equal(out.summary.overall.status.success, 3);
    assert.equal(out.summary.overall.status.game_over, 1);
    assert.equal(out.summary.overall.status.cancelled, 0);
    assert.equal(out.summary.overall.status.infra_error, 0);
    assert.equal(out.summary.overall.passAt1.valid, 4);
    assert.equal(out.summary.overall.passAt1.successes, 3);
    assert.equal(out.summary.overall.passAt1.rate, 0.75);
    assert.equal(state.resumePromptSeenWithHistory, true, "503 auto-resume did not happen through matrix policy");
    assert.ok(state.outageRequests >= 3, `Expected native 503 retries before PAUSED, got ${state.outageRequests}`);

    const highCell = out.summary.cells.find((c) => c.slotId === "high-win")!;
    const offCell = out.summary.cells.find((c) => c.slotId === "off-mix")!;
    assert.equal(highCell.passAt1.rate, 1);
    assert.equal(offCell.passAt1.rate, 0.5);
    assert.equal(offCell.status.game_over, 1);

    const matrixJsonl = (await readFile(out.resultsFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as RunResult);
    assert.equal(matrixJsonl.length, 4);
    assert.equal(await exists(globalResultsFile), false, "Matrix must not write to global results.jsonl");

    for (const r of matrixJsonl) {
      assert.ok(r.matrix, "RunResult must carry matrix tag");
      assert.equal(r.matrix!.planId, plan.planId);
      assert.equal(r.goal, BENCHMARK_GOAL);
      assert.ok(r.usageTokens, "Real pi usage should populate usageTokens");
      assert.ok(r.usageTokens!.input > 0 && r.usageTokens!.output > 0);
      assert.ok(r.provenance && typeof r.provenance.pi === "string" && r.provenance.pi.includes("1.12"));
    }
    const gameOverRes = matrixJsonl.find((r) => r.status === "game_over")!;
    assert.equal(gameOverRes.gameOverReason, "traced");
    assert.ok((gameOverRes.providerPauses ?? 0) >= 1, "game_over after auto-resume should record providerPauses >= 1");
    assert.ok(gameOverRes.score > 0 && gameOverRes.score < 1);
    assert.ok(out.summary.overall.cost && out.summary.overall.cost.amount > 0);

    // mix#1 must NOT replay its tool after resume (exactly 1 command on that instance).
    assert.equal(locals[1]!.cmdCount, 1, "Auto-resume must continue session without replaying hn_cmd");

    // Re-running an already-completed matrix must execute zero new attempts.
    let rerunCount = 0;
    const rerun = await runMatrix(
      plan,
      { onProgress: () => { rerunCount++; } },
      { runtimeDir: tempRuntime, keyForConfig: async () => "mx-e2e-key" },
    );
    assert.equal(rerun.state, "completed");
    assert.equal(rerunCount, 0, "Already-completed matrix re-invocation must execute 0 attempts");
    assert.equal(rerun.summary.overall.passAt1.rate, 0.75);

    // CLI --dry-run end-to-end (read-only; no stored key for fresh endpoint -> exit 1 with MISSING).
    const drySpecPath = path.join(tempRuntime, "dry-run-matrix.json");
    await writeFile(drySpecPath, JSON.stringify(specJson, null, 2));
    const cliResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--no-install", path.join(process.cwd(), "src", "cli.tsx"), "bench", drySpecPath, "--dry-run"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => { stdout += d; });
      child.stderr.on("data", (d) => { stderr += d; });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(cliResult.code, 1, `dry-run without stored key should exit 1, got ${cliResult.code}: ${cliResult.stderr}`);
    assert.match(cliResult.stdout, /Dry run only/);
    assert.match(cliResult.stdout, /MISSING/);
    assert.match(cliResult.stdout, /high-win/);

    console.log(
      "PASS smoke:matrix — real pi 1.12.0 child processes across 4 matrix attempts: cell bucketing (high vs off on wire), 503 -> PAUSED -> matrix auto-resume without tool replay -> game_over(traced) with partial score, dual-token ACL, usageTokens + cost, matrix-only JSONL (global untouched), 0 re-run on repeat invocation, and CLI --dry-run preflight.",
    );
  } finally {
    await new Promise<void>((resolve) => model.close(() => resolve()));
    await rm(tempRuntime, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((error) => {
  console.error("smoke:matrix FAILED:", error);
  process.exitCode = 1;
});
