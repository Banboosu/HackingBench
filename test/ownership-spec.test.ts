import test from "node:test";
import assert from "node:assert/strict";
import { acquireGameMutex } from "../src/core/ownership.js";
import { computeHarnessSpecHash } from "../src/core/spec.js";
import {
  computeMilestoneScore,
  parseGameOverMarker,
  wilson95,
} from "../src/core/benchmark.js";
import { defaults } from "../src/config.js";

test("game runtime mutex enforces non-blocking and bounded mutual exclusion", async () => {
  const first = await acquireGameMutex({
    name: "Local\\HackingBench.Test.Mutex.A",
    timeoutMs: 0,
  });
  try {
    await assert.rejects(
      () =>
        acquireGameMutex({
          name: "Local\\HackingBench.Test.Mutex.A",
          timeoutMs: 0,
        }),
      /game runtime lock/,
    );
    const started = performance.now();
    await assert.rejects(
      () =>
        acquireGameMutex({
          name: "Local\\HackingBench.Test.Mutex.A",
          timeoutMs: 40,
        }),
      /game runtime lock/,
    );
    // Intentional real-clock assertion: exercises kernel/timeout expiry path.
    assert.ok(performance.now() - started >= 25);
  } finally {
    await first.release();
  }
  const second = await acquireGameMutex({
    name: "Local\\HackingBench.Test.Mutex.A",
    timeoutMs: 0,
  });
  await second.release();
  await first.release(); // Idempotent release.
});

test("40 concurrent contenders never overlap critical sections", async () => {
  let inside = 0;
  let maxInside = 0;
  await Promise.all(
    Array.from({ length: 40 }, async (_, i) => {
      const lock = await acquireGameMutex({
        name: "Local\\HackingBench.Test.StressMutex",
        timeoutMs: 2000,
      });
      try {
        inside++;
        maxInside = Math.max(maxInside, inside);
        // Yield microtasks (not wall-clock timers) to stress interleaved handoff.
        await Promise.resolve();
        await Promise.resolve();
        inside--;
      } finally {
        await lock.release();
      }
    }),
  );
  assert.equal(maxInside, 1);
});

test("different named game mutexes do not block each other", async () => {
  const a = await acquireGameMutex({
    name: "Local\\HackingBench.Test.Mutex.B1",
    timeoutMs: 0,
  });
  const b = await acquireGameMutex({
    name: "Local\\HackingBench.Test.Mutex.B2",
    timeoutMs: 0,
  });
  await a.release();
  await b.release();
});

test("harness spec hash separates semantics-changing config from endpoint/model axes", async () => {
  const base = defaults();
  const h1 = await computeHarnessSpecHash(base);
  const h2 = await computeHarnessSpecHash({ ...base });
  assert.match(h1, /^[a-f0-9]{64}$/);
  assert.equal(h1, h2);
  for (const changed of [
    { ...base, contextWindow: base.contextWindow + 1000 },
    { ...base, skipIntro: !base.skipIntro },
    { ...base, knowledge: "L0" as const },
    { ...base, observation: "text+image" as const },
    { ...base, gameWindowWidth: base.gameWindowWidth - 100 },
  ]) {
    assert.notEqual(await computeHarnessSpecHash(changed), h1);
  }
});

test("milestone score, Wilson CI and game-over marker contracts", () => {
  assert.equal(
    computeMilestoneScore({
      tutorialDone: false,
      missionsFinished: 0,
      victory: true,
    }),
    1,
  );
  assert.equal(
    computeMilestoneScore({
      tutorialDone: true,
      missionsFinished: 5,
      victory: false,
    }),
    0.2,
  );
  assert.equal(
    computeMilestoneScore({
      tutorialDone: true,
      missionsFinished: 500,
      victory: false,
    }),
    0.7,
  );
  assert.equal(
    computeMilestoneScore({
      tutorialDone: false,
      missionsFinished: -3,
      victory: false,
    }),
    0,
  );
  assert.equal(wilson95(1, 0), null);
  const ci = wilson95(5, 10)!;
  assert.ok(ci.low > 0.2 && ci.low < 0.3 && ci.high > 0.7 && ci.high < 0.8);
  const narrow = wilson95(50, 100)!;
  assert.ok(narrow.high - narrow.low < ci.high - ci.low);

  assert.equal(parseGameOverMarker({ reason: "traced" })?.reason, "traced");
  assert.equal(parseGameOverMarker({ reason: "instability" }), null);
  assert.equal(parseGameOverMarker(null), null);
});
