import test from "node:test";
import assert from "node:assert/strict";
import { decideSkipIntroBootAction } from "../src/game/session.js";

test("skipIntro decision waits through boot and early locked tutorial, dismisses when tutorial module present, completes on flag+absence", () => {
  // Early boot: no tutorial process yet -> wait (never treat premature no-tutorial as done).
  assert.equal(
    decideSkipIntroBootAction({ booting: true, tutorialPresent: false, tutorialCompleteFlag: false }).kind,
    "wait",
  );
  // Tutorial present even before flag set -> request native close dismissal.
  assert.equal(
    decideSkipIntroBootAction({
      booting: false,
      tutorialPresent: true,
      tutorialCompleteFlag: false,
      processes: { exes: [{ pid: 9, type: "AdvancedTutorial" }] },
    }).kind,
    "close_tutorial",
  );
  // Edge case: flag set prematurely while tutorial module still exists -> close tutorial, not done.
  assert.equal(
    decideSkipIntroBootAction({
      booting: false,
      tutorialPresent: true,
      tutorialCompleteFlag: true,
      processes: { exes: [{ pid: 9, type: "AdvancedTutorial" }] },
    }).kind,
    "close_tutorial",
  );
  // Flag set and tutorial process gone, but still booting -> wait, not done.
  assert.equal(
    decideSkipIntroBootAction({ booting: true, tutorialPresent: false, tutorialCompleteFlag: true }).kind,
    "wait",
  );
  // Fully settled: tutorial gone + TutorialComplete flag + not booting -> done.
  assert.deepEqual(
    decideSkipIntroBootAction({ booting: false, tutorialPresent: false, tutorialCompleteFlag: true, processes: { exes: [] } }),
    { kind: "done" },
  );
});
