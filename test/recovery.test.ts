import test from "node:test";
import assert from "node:assert/strict";
import {
  ProviderRecovery,
  RESUME_PROMPT,
  ResumeRejectedError,
  classifyProviderError,
  type ProviderErrorKind,
} from "../src/core/recovery.js";

function fixture() {
  let now = 0;
  const events: string[] = [];
  const kinds: Array<ProviderErrorKind | undefined> = [];
  let requests = 0;
  let restart = async () => {};
  const recovery = new ProviderRecovery({
    now: () => now,
    restart: async () => {
      requests++;
      await restart();
    },
    paused: (reason, kind) => {
      events.push(`paused:${reason}`);
      kinds.push(kind);
    },
    resumed: () => events.push("resumed"),
    fatal: (error) => events.push(`fatal:${error.message}`),
    rejected: (error) => events.push(`rejected:${error.message}`),
  });
  return {
    recovery,
    events,
    kinds,
    requests: () => requests,
    time: (value: number) => {
      now = value;
    },
    restart: (value: () => Promise<void>) => {
      restart = value;
    },
  };
}

test("settled provider failures pause without finishing or issuing more model requests", () => {
  for (const reason of [
    "Connection error.",
    "429 rate limit",
    "503 overloaded",
    "Request timed out",
    "Compaction request failed",
    "ECONNRESET socket closed",
  ]) {
    const f = fixture();
    assert.equal(f.recovery.settled(reason), false);
    assert.equal(f.recovery.paused, true);
    assert.equal(f.requests(), 0);
    assert.deepEqual(f.events, [`paused:${reason}`]);
    assert.deepEqual(f.kinds, ["retryable"]);
    assert.equal(f.recovery.settled(reason), false);
    assert.equal(f.recovery.settled(""), false);
    assert.equal(f.recovery.snapshot().providerPauses, 1);
  }
});

test("classifyProviderError separates auth, request and retryable without port/number false positives", () => {
  assert.equal(classifyProviderError("401 Unauthorized"), "auth");
  assert.equal(classifyProviderError("HTTP 403 forbidden"), "auth");
  assert.equal(classifyProviderError("Invalid API key provided"), "auth");
  assert.equal(classifyProviderError("authentication failed"), "auth");
  assert.equal(classifyProviderError("400 bad request"), "request");
  assert.equal(classifyProviderError("invalid_request_error: bad schema"), "request");
  assert.equal(classifyProviderError("context length exceeded"), "request");
  assert.equal(classifyProviderError("maximum context window reached"), "request");
  assert.equal(classifyProviderError("connect ECONNREFUSED 127.0.0.1:401"), "retryable");
  assert.equal(classifyProviderError("listen port 4030 busy"), "retryable");
  assert.equal(classifyProviderError("error 4096 bytes"), "retryable");
  for (const m of ["429 Too Many Requests", "502 Bad Gateway", "500 internal", "timeout", "compaction failed"])
    assert.equal(classifyProviderError(m), "retryable", m);
});

test("auth and request errors still pause and pass their kind to the paused hook", () => {
  const f = fixture();
  assert.equal(f.recovery.settled("401 Unauthorized"), false);
  assert.deepEqual(f.kinds, ["auth"]);
  assert.equal(f.recovery.paused, true);
});

test("resume keeps the same recovery object and counts pause duration separately", async () => {
  const f = fixture();
  f.time(100);
  f.recovery.settled("Connection error.");
  f.time(600);
  assert.deepEqual(f.recovery.snapshot(), {
    providerPauses: 1,
    providerPauseMs: 500,
  });
  await f.recovery.resume();
  assert.equal(f.requests(), 1);
  assert.equal(f.recovery.paused, false);
  assert.equal(f.recovery.settled(""), true);
  f.time(1000);
  assert.deepEqual(f.recovery.snapshot(), {
    providerPauses: 1,
    providerPauseMs: 500,
  });
  assert.deepEqual(f.events, ["paused:Connection error.", "resumed"]);
  assert.match(RESUME_PROMPT, /First use hn_screen/);
  assert.match(RESUME_PROMPT, /do not blindly replay/);
});

test("resumed is emitted only after restart resolves and pause clock accrues until then", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.restart(() => gate.promise);
  f.time(100);
  f.recovery.settled("429 rate limit");
  f.time(200);
  const pending = f.recovery.resume();
  assert.equal(f.recovery.paused, true, "UI stays PAUSED until resume is confirmed");
  f.time(500);
  assert.deepEqual(f.events, ["paused:429 rate limit"]);
  assert.equal(f.recovery.snapshot().providerPauseMs, 400);
  f.time(800);
  assert.equal(f.recovery.snapshot().providerPauseMs, 700);
  gate.resolve();
  await pending;
  assert.equal(f.recovery.paused, false);
  assert.deepEqual(f.events, ["paused:429 rate limit", "resumed"]);
  f.time(2000);
  assert.deepEqual(f.recovery.snapshot(), {
    providerPauses: 1,
    providerPauseMs: 700,
  });
});

test("restart throw reverts to paused, emits rejected (not resumed/fatal), preserves pause time and allows retry", async () => {
  const f = fixture();
  f.restart(async () => {
    f.time(300);
    throw new Error("Pi RPC rejected prompt");
  });
  f.time(100);
  f.recovery.settled("503 overloaded");
  await assert.rejects(() => f.recovery.resume(), /Pi RPC rejected prompt/);
  assert.equal(f.recovery.paused, true);
  f.time(500);
  assert.deepEqual(f.events, [
    "paused:503 overloaded",
    "rejected:Pi RPC rejected prompt",
  ]);
  assert.deepEqual(f.recovery.snapshot(), {
    providerPauses: 1,
    providerPauseMs: 400,
  });

  f.restart(async () => {
    f.time(700);
  });
  await f.recovery.resume();
  assert.equal(f.recovery.paused, false);
  assert.equal(f.events.at(-1), "resumed");
  assert.deepEqual(f.recovery.snapshot(), {
    providerPauses: 1,
    providerPauseMs: 600,
  });
});

test("ResumeRejectedError from deterministic rejection is surfaced via rejected without fatal", async () => {
  const f = fixture();
  f.restart(async () => {
    throw new ResumeRejectedError("disposition handled");
  });
  f.recovery.settled("Connection error.");
  await assert.rejects(() => f.recovery.resume(), /disposition handled/);
  assert.equal(f.recovery.paused, true);
  assert.equal(f.events.some((e) => e.startsWith("fatal:")), false);
  assert.deepEqual(f.events, [
    "paused:Connection error.",
    "rejected:disposition handled",
  ]);
});

test("concurrent resumes cannot submit duplicate prompts", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.restart(() => gate.promise);
  f.recovery.settled("Connection error.");
  const first = f.recovery.resume();
  await assert.rejects(() => f.recovery.resume(), /No paused/);
  assert.equal(f.requests(), 1);
  gate.resolve();
  await first;
});

test("repeated provider outages can be manually resumed without an attempt quota", async () => {
  const f = fixture();
  for (let i = 0; i < 100; i++) {
    assert.equal(f.recovery.settled("Connection error."), false);
    await f.recovery.resume();
  }
  assert.equal(f.requests(), 100);
  assert.equal(f.recovery.snapshot().providerPauses, 100);
  assert.equal(
    f.events.some((e) => e.startsWith("fatal:")),
    false,
  );
});

test("a new provider failure before resume acknowledgement is not accidentally unpaused", async () => {
  const f = fixture();
  f.time(100);
  f.restart(async () => {
    f.time(250);
    f.recovery.settled("503 overloaded");
  });
  f.recovery.settled("Connection error.");
  f.time(200);
  await f.recovery.resume();
  assert.equal(f.recovery.paused, true);
  assert.equal(f.recovery.snapshot().providerPauses, 2);
  assert.equal(f.events.includes("resumed"), false);
  assert.deepEqual(f.recovery.snapshot(), {
    providerPauses: 2,
    providerPauseMs: 150,
  });
  f.time(400);
  assert.equal(f.recovery.snapshot().providerPauseMs, 300);
});

test("stopping while paused freezes pause statistics and rejects later resume", async () => {
  const f = fixture();
  f.recovery.settled("Connection error.");
  f.time(200);
  f.recovery.close();
  f.time(900);
  await assert.rejects(() => f.recovery.resume(), /No paused/);
  assert.equal(f.recovery.settled(""), false);
  assert.deepEqual(f.recovery.snapshot(), {
    providerPauses: 1,
    providerPauseMs: 200,
  });
  assert.equal(f.requests(), 0);
});

test("close during an in-flight resume prevents resumed event and freezes pause clock", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.restart(() => gate.promise);
  f.recovery.settled("503 overloaded");
  f.time(100);
  const pending = f.recovery.resume();
  f.time(200);
  f.recovery.close();
  gate.resolve();
  await pending;
  f.time(999);
  assert.equal(f.recovery.paused, false);
  assert.equal(f.events.includes("resumed"), false);
  assert.deepEqual(f.recovery.snapshot(), {
    providerPauses: 1,
    providerPauseMs: 200,
  });
});
