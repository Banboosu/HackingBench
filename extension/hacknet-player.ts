import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Bridge } from "../src/game/bridge.js";
import { Player, toCompactJson } from "../src/game/player.js";
import { PLAYER_TOOLS } from "../src/core/safety.js";

export default function hacknetPlayer(pi: ExtensionAPI) {
  const screenshots = process.env.HACKINGBENCH_IMAGES === "1";
  const names: string[] = [
    ...PLAYER_TOOLS,
    ...(screenshots ? ["hn_screenshot"] : []),
  ];
  let bridge: Bridge | undefined;
  let player: Player | undefined;
  let closed = false;
  const shutdown = new AbortController();
  let connecting: Promise<Player> | undefined;

  // Single-flight lazy connect: concurrent parallel tool calls share one Bridge
  // connection and one Player; Bridge multiplexes in-flight requests by id.
  const ensurePlayer = (signal?: AbortSignal): Promise<Player> => {
    if (closed) return Promise.reject(new Error("Session is shutting down."));
    if (player) return Promise.resolve(player);
    if (!connecting) {
      connecting = (async () => {
        const pipe = process.env.HACKINGBENCH_PIPE;
        const token = process.env.HACKINGBENCH_PIPE_TOKEN;
        if (!pipe || !token)
          throw new Error("Benchmark bridge configuration is missing.");
        const nextBridge = new Bridge(pipe, token, 8000, {
          role: "player",
        });
        try {
          await nextBridge.connect(
            signal
              ? AbortSignal.any([signal, shutdown.signal])
              : shutdown.signal,
          );
          if (closed || shutdown.signal.aborted) {
            nextBridge.close();
            throw new Error("Session is shutting down.");
          }
          bridge = nextBridge;
          player = new Player(nextBridge);
          return player;
        } catch (e) {
          nextBridge.close();
          throw e;
        } finally {
          connecting = undefined;
        }
      })();
    }
    return connecting;
  };

  const use = async <T>(
    signal: AbortSignal | undefined,
    f: (p: Player) => Promise<T>,
  ): Promise<T> => {
    const p = await ensurePlayer(signal);
    if (closed || shutdown.signal.aborted)
      throw new Error("Session is shutting down.");
    return f(p);
  };

  const result = (value: unknown) => ({
    content: [{ type: "text" as const, text: toCompactJson(value) }],
    details: {},
  });

  const guard = () => {
    pi.setActiveTools(names);
    const active = pi.getActiveTools();
    if (
      active.length !== names.length ||
      active.some((n) => !names.includes(n))
    )
      throw new Error("Player tool loadout assertion failed.");
    return active;
  };

  pi.on("session_start", () => {
    guard();
  });
  pi.on("before_agent_start", () => {
    guard();
  });
  pi.on("tool_call", (event) => {
    if (!names.includes(event.toolName))
      return {
        block: true,
        reason: "Only benchmark player tools are permitted.",
        terminate: true,
      };
  });
  pi.on("user_bash", () => ({
    result: {
      output: "Shell execution is disabled in benchmark sessions.",
      exitCode: 1,
      cancelled: false,
      truncated: false,
    },
  }));
  pi.on("session_shutdown", () => {
    closed = true;
    shutdown.abort();
    bridge?.close();
    bridge = undefined;
    player = undefined;
  });

  pi.registerCommand("bench-status", {
    description: "Runner-only tool-loadout handshake",
    handler: async () => {
      pi.appendEntry("bench.ready", {
        activeTools: guard(),
        protocol: 2,
        nonce: process.env.HACKINGBENCH_RUN_NONCE ?? "",
      });
    },
  });

  // Concurrency contract (pi runs a tool batch in parallel iff NO tool in it is
  // marked "sequential"; otherwise it runs in exact model-emitted order):
  // - Parallel-safe tools below (hn_screen, hn_wait, hn_mail, hn_screenshot) are
  //   pairwise non-conflicting on the bridge/OS: pure snapshots, local timer +
  //   snapshot, or MailServer inbox files (never os.terminal or connectedComp).
  // - Sequential tools touch the single shared terminal (hn_cmd, hn_input),
  //   current connection target / board login state (hn_hub), shell/proxy state
  //   (hn_shell), tutorial step state (hn_tutorial), story mail replies
  //   (hn_reply), or end the attempt (hn_give_up). Batches containing them run
  //   sequentially in order and return ALL results in ONE next LLM request,
  //   saving model round-trips without racing the terminal.
  pi.registerTool({
    name: "hn_cmd",
    label: "Terminal",
    executionMode: "sequential",
    description:
      "Run ONE Hacknet virtual-terminal command via the game's native terminal input path. All in-game exes are allowed; debug/cheat commands and policy-blocked commands (such as mcp) are blocked. Virtual paths like `cd ..` and absolute virtual paths are allowed; host shell chaining is not a host command. Returns compact JSON with `status` (`completed` | `running` | `awaiting_input`), `partial` (`true` when the program is still running after maxWaitMs — call hn_wait or hn_screen before dependent steps and never assume it is done), new/changed `lines` (newest last, tail-preserving), plus `cwd`, `connectedIP`, `prompt`, `awaitingInput`, `inputLocked`, RAM, `shells` and `proxy` state. When `status === \"awaiting_input\"` use `hn_input` (not `hn_cmd`) to answer the prompt. Long-running window exes (crackers) may still need `hn_wait` until the port shows cracked/open.",
    parameters: Type.Object({
      cmd: Type.String({ minLength: 1, maxLength: 256 }),
      maxWaitMs: Type.Optional(
        Type.Number({ minimum: 500, maximum: 20000 }),
      ),
    }),
    async execute(_id, args, signal) {
      return result(
        await use(signal, (p) => p.cmd(args.cmd, signal, args.maxWaitMs)),
      );
    },
  });

  pi.registerTool({
    name: "hn_shell",
    label: "Shell overload",
    executionMode: "sequential",
    description:
      "Drive a Hacknet shell already opened on a compromised node. First run `shell` on a node where you have admin access, repeat on other owned nodes as needed, connect to the proxy target, then use overload; actions apply to ALL active shells: cancel stops overloading, exit closes them. Returns shared compact game state including `shells` (count, ips, each shell's state 0 idle / 1 overloading and targetIP) and `proxy` (proxyActive, overloadTicks) plus `lines`, so no extra hn_screen is needed unless desired. Overload is asynchronous: use hn_wait and check that proxyActive becomes false.",
    parameters: Type.Object({
      action: Type.Unsafe<"overload" | "cancel" | "exit">({
        type: "string",
        enum: ["overload", "cancel", "exit"],
      }),
    }),
    async execute(_id, args, signal) {
      return result(
        await use(signal, (p) => p.shell(args.action, signal)),
      );
    },
  });

  pi.registerTool({
    name: "hn_screen",
    label: "Screen",
    executionMode: "parallel",
    description:
      "Refresh and observe compact game state: terminal tail lines, prompt, awaitingInput, cwd, connectedIP, visible network nodes, RAM, running processes, `shells` and `proxy` state, and active `tutorial` (`text`, `hint`, `canContinue`). No hidden credentials or flags.",
    parameters: Type.Object({}),
    async execute(_id, _args, signal) {
      return result(await use(signal, (p) => p.screen(signal)));
    },
  });

  pi.registerTool({
    name: "hn_wait",
    label: "Wait",
    executionMode: "parallel",
    description:
      "Wait 0.1–30 real seconds for programs or story events, then return the refreshed shared compact game state (terminal lines, shells, proxy, tutorial state, etc.) so no extra hn_screen is required.",
    parameters: Type.Object({
      seconds: Type.Number({ minimum: 0.1, maximum: 30 }),
    }),
    async execute(_id, args, signal) {
      return result(
        await use(signal, (p) => p.wait(args.seconds, signal)),
      );
    },
  });

  pi.registerTool({
    name: "hn_input",
    label: "Prompt input",
    executionMode: "sequential",
    description:
      "Submit input for interactive terminal prompts (`awaitingInput: true`, e.g. `login` username/password or `getString`). Pass `fields: [\"username\", \"password\"]` in ONE call to complete multi-step logins safely: the bridge waits for native prompt transition acknowledgement between fields so values never race. `text` submits one field. Provide `text` or `fields` (not neither). Never executes input as a terminal command. Returns new `prompt`, `awaitingInput`, `ok` and `lines`.",
    parameters: Type.Object({
      text: Type.Optional(Type.String({ maxLength: 256 })),
      fields: Type.Optional(
        Type.Array(Type.String({ maxLength: 256 }), {
          minItems: 1,
          maxItems: 8,
        }),
      ),
    }),
    async execute(_id, args, signal) {
      const fields = args.fields;
      if (fields !== undefined)
        return result(await use(signal, (p) => p.input(fields, signal)));
      const text = args.text;
      if (text !== undefined)
        return result(await use(signal, (p) => p.input(text, signal)));
      throw new Error("Provide either text or fields for hn_input.");
    },
  });

  pi.registerTool({
    name: "hn_tutorial",
    label: "Tutorial button",
    executionMode: "sequential",
    description:
      "Press the currently visible tutorial Continue or Hint button. Returns shared compact game state including the updated `tutorial.text`, `tutorial.hint`, `canContinue` and `lines`, so an extra hn_screen is usually unnecessary. This cannot skip command-driven tutorial steps.",
    parameters: Type.Object({
      action: Type.Unsafe<"continue" | "hint">({
        type: "string",
        enum: ["continue", "hint"],
      }),
    }),
    async execute(_id, args, signal) {
      return result(
        await use(signal, (p) => p.tutorial(args.action, signal)),
      );
    },
  });

  pi.registerTool({
    name: "hn_mail",
    label: "Mail",
    executionMode: "parallel",
    description:
      "List/read ONLY your own game inbox. Pass the stable opaque string `id` from `list` (it survives new incoming mail; numeric indexes are not mail IDs). `list` returns `{ ok, mails: [{ id, subject, sender, unread }] }` (newest first). `read` returns clean human `body` (no internal markup), structured `attachments` (`link`/`account`/`note` with IPs and credentials), `totalChars`, and `nextOffset` when `truncated` (pass `offset` to read the rest).",
    parameters: Type.Object({
      action: Type.String({ enum: ["list", "read"] }),
      id: Type.Optional(Type.String()),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 12000 }),
      ),
    }),
    async execute(_id, args, signal) {
      return result(
        await use(signal, (p) =>
          p.mail(
            args.action as "list" | "read",
            args.id,
            signal,
            args.offset,
            args.limit,
          ),
        ),
      );
    },
  });

  pi.registerTool({
    name: "hn_reply",
    label: "Reply",
    executionMode: "sequential",
    description:
      "Submit an answer/reply for the specific email with this string `id` (from `hn_mail list`) via the game's native sender and objective validation (supports branch missions matching that mail's sender). Use the answer or reply requested by the email (often `complete`). Only claim completion from the tool result / game; never assume a reply succeeded.",
    parameters: Type.Object({
      id: Type.String(),
      answer: Type.String({ maxLength: 2000 }),
    }),
    async execute(_id, args, signal) {
      return result(
        await use(signal, (p) =>
          p.reply(args.id, args.answer, signal),
        ),
      );
    },
  });

  pi.registerTool({
    name: "hn_hub",
    label: "Mission hub",
    executionMode: "sequential",
    description:
      "List/read/accept on the hub board you are currently connected to. Supports `listing:` boards (articles `kind:\"article\"` are readable but NOT acceptable; contracts are `kind:\"contract\"`) and CSEC `contract:` boards (`read` is supported on both kinds of boards). Private boards require normal `login` first. Locked contracts with unmet flag requirements have `canAccept: false` and cannot be accepted; accepting also requires no active mission. Refresh `list` after accepting. DLC `dhs:` boards are outside this benchmark.",
    parameters: Type.Object({
      action: Type.String({ enum: ["list", "read", "accept"] }),
      id: Type.Optional(Type.String()),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 12000 }),
      ),
    }),
    async execute(_id, args, signal) {
      return result(
        await use(signal, (p) =>
          p.hub(
            args.action as "list" | "read" | "accept",
            args.id,
            signal,
            args.offset,
            args.limit,
          ),
        ),
      );
    },
  });

  pi.registerTool({
    name: "hn_give_up",
    label: "Give up",
    executionMode: "sequential",
    description:
      "End this attempt if you cannot progress. Do not claim success; completion is checked independently.",
    parameters: Type.Object({ reason: Type.String({ maxLength: 1000 }) }),
    async execute(_id, args) {
      return {
        ...result({ reason: args.reason }),
        details: { benchStatus: "gave_up" },
        terminate: true,
      };
    },
  });

  if (screenshots)
    pi.registerTool({
      name: "hn_screenshot",
      label: "Game screenshot",
      executionMode: "parallel",
      description:
        "Capture ONLY the Hacknet framebuffer, not the desktop. Use with a vision-capable model. Read-only; safe to batch with hn_mail or hn_screen in one response.",
      parameters: Type.Object({}),
      async execute(_id, _args, signal) {
        const image = await use(signal, (p) => p.capture(signal));
        return {
          content: [
            {
              type: "image" as const,
              data: image.data,
              mimeType: image.mimeType,
            },
          ],
          details: {},
        };
      },
    });
}
