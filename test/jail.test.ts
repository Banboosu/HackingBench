import test from "node:test";
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { temporaryDirectory } from "./fixtures.js";
import path from "node:path";
import {
  buildPiConfig,
  createJail,
  resolvePlayerModelSpec,
  SYSTEM_PROMPT,
  CHEATSHEET,
} from "../src/pi/jail.js";
import { configSchema, defaults } from "../src/config.js";
import { CONTROLLER_DIR, endpointIdentity } from "../src/pi/project.js";
import { randomUUID } from "node:crypto";
import {
  manualModel,
  saveModelCache,
} from "../src/pi/discovery.js";
import { providerCatalog, steamLibraryPaths } from "../src/environment.js";
import { PLAYER_TOOLS } from "../src/core/safety.js";
import extension from "../extension/hacknet-player.js";

test("isolated pi models.json includes optional non-secret provider headers only when set", async () => {
  const dir = await temporaryDirectory("jail-headers-");
  try {
    const parsedWithHeaders = configSchema.parse({
      headers: { "User-Agent": "opencode/2.3.2" },
    });
    assert.deepEqual(parsedWithHeaders.headers, {
      "User-Agent": "opencode/2.3.2",
    });
    const withHeaders = await createJail(
      { ...defaults(), headers: { "User-Agent": "opencode/2.3.2" } },
      dir,
      "dummy-secret",
      "tcp://127.0.0.1:1",
      "pipe-token",
    );
    assert.equal(withHeaders.args.includes("--no-session"), true);
    const modelsRaw: unknown = JSON.parse(
      await readFile(path.join(dir, "pi-agent", "models.json"), "utf8"),
    );
    assert.ok(modelsRaw && typeof modelsRaw === "object" && "providers" in modelsRaw);
    const providers = modelsRaw.providers;
    assert.ok(providers && typeof providers === "object" && "bench" in providers);
    const bench = providers.bench;
    assert.ok(bench && typeof bench === "object" && "headers" in bench);
    assert.deepEqual(bench.headers, { "User-Agent": "opencode/2.3.2" });
    assert.ok(!JSON.stringify(modelsRaw).includes("dummy-secret"));

    const dir2 = await temporaryDirectory("jail-noheaders-");
    try {
      await createJail(defaults(), dir2, "dummy-secret", "test-pipe", "tok");
      const plainRaw: unknown = JSON.parse(
        await readFile(path.join(dir2, "pi-agent", "models.json"), "utf8"),
      );
      assert.ok(plainRaw && typeof plainRaw === "object" && "providers" in plainRaw);
      const plainProviders = plainRaw.providers;
      assert.ok(plainProviders && typeof plainProviders === "object" && "bench" in plainProviders);
      const plainBench = plainProviders.bench;
      assert.ok(plainBench && typeof plainBench === "object");
      assert.equal("headers" in plainBench, false);
    } finally {
      await rm(dir2, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("isolated pi config never stores credentials or discovers global extensions", async () => {
  const dir = await temporaryDirectory("jail-");
  try {
    const jail = await createJail(
      defaults(),
      dir,
      "dummy-secret",
      "test-pipe",
      "pipe-token",
    );
    const settings = await readFile(
      path.join(dir, "pi-agent", "settings.json"),
      "utf8",
    );
    const models = await readFile(
      path.join(dir, "pi-agent", "models.json"),
      "utf8",
    );
    assert.ok(!settings.includes("dummy-secret"));
    assert.ok(!models.includes("dummy-secret"));
    assert.match(models, /\$HACKINGBENCH_API_KEY/);
    assert.equal(jail.env.HACKINGBENCH_API_KEY, "dummy-secret");
    assert.ok(jail.args.includes("--no-mcp"));
    assert.ok(jail.args.includes("--no-extensions"));
    assert.ok(jail.args.includes("--no-context-files"));
    assert.ok(jail.args.includes("--no-approve"));
    assert.ok(jail.args.includes("--no-session"));
    assert.equal(
      jail.args[jail.args.indexOf("--tools") + 1],
      PLAYER_TOOLS.join(","),
    );
    assert.equal(jail.args.includes("--api-key"), false);
    assert.deepEqual(JSON.parse(settings).packages, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("knowledge/observation settings reach the isolated prompt and exact text/image player loadout", async () => {
  const dir = await temporaryDirectory("jail-modes-");
  try {
    for (const knowledge of ["L0", "L1"] as const) {
      for (const observation of ["text", "text+image"] as const) {
        const runDir = path.join(dir, `${knowledge}-${observation}`);
        const jail = await createJail(
          { ...defaults(), knowledge, observation },
          runDir,
          "fixture-secret",
          "fixture-pipe",
          "fixture-token",
        );
        const prompt = jail.args[jail.args.indexOf("--system-prompt") + 1];
        assert.equal(
          prompt,
          SYSTEM_PROMPT + (knowledge === "L1" ? "\n\n" + CHEATSHEET : ""),
        );
        const tools = jail.args[jail.args.indexOf("--tools") + 1]!.split(",");
        assert.deepEqual(tools, [
          ...PLAYER_TOOLS,
          ...(observation === "text+image" ? ["hn_screenshot"] : []),
        ]);
        assert.equal(
          jail.env.HACKINGBENCH_IMAGES,
          observation === "text+image" ? "1" : "0",
        );
        const models = JSON.parse(
          await readFile(path.join(runDir, "pi-agent", "models.json"), "utf8"),
        );
        assert.deepEqual(
          models.providers.bench.models[0].input,
          observation === "text+image" ? ["text", "image"] : ["text"],
        );
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skipIntro tells the isolated player to read mail without adding tools", async () => {
  const dir = await temporaryDirectory("jail-intro-");
  try {
    const jail = await createJail(
      { ...defaults(), skipIntro: true },
      dir,
      "fixture-secret",
      "fixture-pipe",
      "fixture-token",
    );
    const prompt = jail.args[jail.args.indexOf("--system-prompt") + 1]!;
    assert.match(prompt, /opening animation delays were skipped/);
    assert.match(prompt, /Start by reading your inbox/);
    assert.equal(
      jail.args[jail.args.indexOf("--tools") + 1],
      PLAYER_TOOLS.join(","),
    );
    assert.equal(
      jail.env.HACKINGBENCH_SKIP_INTRO,
      undefined,
      "Player must not control startup flags.",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pi-provider import reads only safe model metadata, not credentials or commands", async () => {
  const dir = await temporaryDirectory("catalog-");
  try {
    const file = path.join(dir, "models.json");
    await writeFile(
      file,
      JSON.stringify({
        providers: {
          valid: {
            baseUrl: "https://example.com/v1",
            api: "openai-responses",
            apiKey: "!this-must-not-execute",
            headers: { Authorization: "secret" },
            models: [{ id: "good" }],
          },
          unsafe: {
            baseUrl: "https://secret@host/v1",
            api: "openai-responses",
            models: [{ id: "bad" }],
          },
          command: {
            baseUrl: "!do-not-run",
            api: "openai-responses",
            models: [{ id: "bad" }],
          },
          plaintext: {
            baseUrl: "http://remote.example/v1",
            api: "openai-responses",
            models: [{ id: "bad" }],
          },
          filesystem: {
            baseUrl: "file:///private",
            api: "openai-responses",
            models: [{ id: "bad" }],
          },
        },
      }),
    );
    assert.deepEqual(await providerCatalog(file), [
      {
        provider: "valid",
        model: "good",
        api: "openai-responses",
        baseUrl: "https://example.com/v1",
      },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("Steam VDF paths handle escaped Windows separators", () => {
  assert.deepEqual(
    steamLibraryPaths('"0" { "path" "D:\\\\Game\\\\SteamLibrary" }'),
    ["D:\\Game\\SteamLibrary"],
  );
});
function mockPi(ignoreSelection = false) {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Function>();
  let active = ["read", "bash", "evil"];
  const pi: any = {
    registerTool: (t: any) => tools.set(t.name, t),
    on: (event: string, h: Function) => handlers.set(event, h),
    registerCommand: () => {},
    setActiveTools: (names: string[]) => {
      if (!ignoreSelection) active = [...names];
    },
    getActiveTools: () => active,
    appendEntry: () => {},
  };
  return { pi, tools, handlers };
}
test("resolvePlayerModelSpec clamps thinking via catalog capability and honors text+image", async () => {
  const dir = await temporaryDirectory("model-spec-");
  const baseUrl = `https://jail-spec-${randomUUID()}.example/v1`;
  const baseConfig = { ...defaults(), baseUrl, model: "test-model" };
  const cacheFile = path.join(
    CONTROLLER_DIR,
    `${endpointIdentity(baseConfig)}.catalog.json`,
  );
  try {
    await saveModelCache(baseConfig, [
      {
        ...manualModel({ ...baseConfig, contextWindow: 64000, maxOutputTokens: 4096 }, true),
        contextWindow: 128000,
        thinkingLevelMap: { high: null },
        input: ["text"],
      },
    ]);
    const spec = await resolvePlayerModelSpec({
      ...baseConfig,
      thinking: "high",
      observation: "text+image",
    });
    assert.equal(spec.reasoning, true);
    assert.equal(spec.thinking, "medium");
    assert.deepEqual(
      spec.input,
      ["text", "image"],
      "Explicit text+image must never narrow to text-only",
    );

    const offJail = await buildPiConfig(
      { ...baseConfig, thinking: "off" },
      { mode: "player", runDir: path.join(dir, "off"), key: "k", pipe: "p", token: "t" },
    );
    assert.equal(offJail.thinking, "off");
    assert.equal(
      offJail.args[offJail.args.indexOf("--thinking") + 1],
      "off",
    );
    const models = JSON.parse(
      await readFile(path.join(dir, "off", "pi-agent", "models.json"), "utf8"),
    );
    assert.equal(models.providers.bench.models[0].reasoning, true);
    assert.equal(offJail.env.HACKINGBENCH_RUN_NONCE, offJail.nonce);
    assert.ok(offJail.nonce.length > 0);

    await saveModelCache(baseConfig, [
      manualModel(baseConfig, false),
    ]);
    const nonReasoning = await resolvePlayerModelSpec({
      ...baseConfig,
      thinking: "high",
    });
    assert.deepEqual(
      { reasoning: nonReasoning.reasoning, thinking: nonReasoning.thinking },
      { reasoning: false, thinking: "off" },
    );
  } finally {
    await rm(cacheFile, { force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

test("probe jail config builds --no-tools args without player extension or bridge credentials", async () => {
  const dir = await temporaryDirectory("probe-jail-");
  try {
    const jail = await buildPiConfig(defaults(), {
      mode: "probe",
      runDir: dir,
      key: "probe-key",
      pipe: "should-not-leak",
      token: "should-not-leak",
      nonce: "probe-nonce",
    });
    assert.ok(jail.args.includes("--no-tools"));
    assert.ok(jail.args.includes("--mode"));
    assert.ok(jail.args.includes("rpc"));
    assert.equal(jail.args.includes("--tools"), false);
    assert.equal(jail.args.includes("-e"), false);
    assert.equal(
      jail.args.filter((a) => a === "--system-prompt").length,
      1,
    );
    assert.equal(
      jail.args[jail.args.indexOf("--system-prompt") + 1],
      "You are a connectivity test. Reply READY. Do not call tools.",
    );
    assert.equal(jail.args.includes("SYSTEM_PROMPT"), false);
    assert.ok(!jail.args.some((a) => a.includes("hacknet-player.ts")));
    assert.equal(jail.env.HACKINGBENCH_PIPE, undefined);
    assert.equal(jail.env.HACKINGBENCH_PIPE_TOKEN, undefined);
    assert.equal(jail.env.HACKINGBENCH_API_KEY, "probe-key");
    assert.equal(jail.nonce, "probe-nonce");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("L0 prompt omits strategy/story hints and L1 cheatsheet uses exact exe filenames", () => {
  assert.doesNotMatch(SYSTEM_PROMPT, /overload/i);
  assert.doesNotMatch(
    SYSTEM_PROMPT,
    /Sequencer|eOS_DeviceScanner|eosDeviceScan|SSHcrack/i,
  );
  assert.match(CHEATSHEET, /eosDeviceScan\.exe/);
  assert.doesNotMatch(CHEATSHEET, /eOS_DeviceScanner/);
  assert.match(CHEATSHEET, /scp/);
});

test("player extension hardens loadout and denies unknown tools without an admission limit", async () => {
  const mock = mockPi();
  extension(mock.pi);
  mock.handlers.get("session_start")!();
  assert.deepEqual(mock.pi.getActiveTools(), PLAYER_TOOLS);
  assert.deepEqual([...mock.tools.keys()].sort(), [...PLAYER_TOOLS].sort());
  assert.equal(
    mock.handlers.get("tool_call")!({ toolName: "bash" }).block,
    true,
  );
  // Repeated admitted calls are never blocked by a counter.
  for (let i = 0; i < 100; i++)
    assert.equal(
      mock.handlers.get("tool_call")!({ toolName: "hn_screen" }),
      undefined,
    );
  const givenUp = await mock.tools
    .get("hn_give_up")
    .execute("id", { reason: "stuck" });
  assert.equal(givenUp.terminate, true);
  assert.equal(givenUp.details.benchStatus, "gave_up");
  const bad = mockPi(true);
  extension(bad.pi);
  assert.throws(() => bad.handlers.get("session_start")!(), /assertion/);
});
