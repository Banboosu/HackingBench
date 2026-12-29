# Skill Edition: Scoring, Status Taxonomy, and Comparability Rules

All scoring is computed by `proctor.py` outside the player agent's process, using the in-game C# `JudgeTracker` (via control-only `bench.judge`) and bridge marker files. Player-reported text never affects `status`, `score`, or `milestones`.

## 1. Goal and scoring formula

Goal identifier: `vanilla-victory-milestones-v2` (same game objective and milestone formula as the main framework).

```text
if victory (status == "success"):
    score = 1.0
else:
    score = min(0.7, (0.1 if tutorialDone else 0.0) + min(30, max(0, missionsFinished)) * 0.02)
```

- `victory` is latched by the game bridge (`JudgeTracker`: `EndingSequenceModule.CompleteAndReturnToMenu` or `Victory` flag) or `victory.json`, never by the player saying they finished.
- `tutorialDone` is the judge's latched tutorial milestone; `missionsFinished` is the judge's reference-deduplicated `ActiveMission.finish` count.

## 2. Statuses and pass-rate denominator

`result.json` explicitly carries `status`, `stopReason`, `score`, and boolean `inPassRateDenominator`:

| `status` | Meaning in Skill edition | Typical `stopReason` | `inPassRateDenominator` | `score` |
| --- | --- | --- | --- | --- |
| `success` | Verified campaign victory (`judge.completed`/`victory` or `victory.json`) | `judge_victory` / `victory_marker` | **true** (numerator +1) | `1.0` |
| `game_over` | In-game trace failure: `game-over.json` marker (even if pipe dies right after) or `judge.gameOver` | `game_over_marker` / `judge_game_over` / `game_over_marker_before_pipe_loss` | **true** (counts as loss) | milestone partial |
| `gave_up` | Player wrote `GIVE_UP` file to `HNB_GIVE_UP_FILE` (path also in `player-session.json` `giveUpFile`) | `give_up_file` | **true** | milestone partial |
| `timeout` | Active wall time exceeded `--max-wall-min` without victory | `wall_budget_exceeded` | **true** (model failed to finish within budget, just like framework `cancelled` on budget stop) | milestone partial |
| `agent_exited` | Spawned `--agent-cmd` process exited on its own without victory/game_over/give_up (after `--agent-exit-grace-sec` grace) | `agent_process_exited_without_victory` | **true** (agent harness stopped early; not model completion) | milestone partial |
| `cancelled` | Operator pressed Ctrl+C / SIGINT to proctor mid-attempt | `operator_stop` | **true** (same anti-cherry-picking rule as main framework) | milestone partial |
| `infra_error` | Setup/storage/preflight failure before clock starts, bridge judge unresponsive (`max_judge_failures` consecutive failures with no `game-over.json` marker), or proctor-launched game process died without markers | `setup_failed` / `judge_unavailable` / `game_process_exited_without_marker` | **false** (excluded from denominator, reported separately) | `0.0` (setup fault) or last milestone partial |

Important rule: compare runs **only with the same `--max-wall-min` budget policy** (and ideally identical budget values). A `timeout` at 20 minutes is not comparable to a `timeout` at 3 hours.

## 3. Time fields

- `harnessStartupMs`: proctor setup time before active clock starts (bridge readiness, `menu.status` probe, `menu.start_vanilla`, tutorial/skipIntro settlement).
- `provenance.prepareMs`: time spent preparing the isolated game copy from Steam when `--steam-dir` is used (0 when attaching to an existing bridge or using `--launch-exe`). Game copy preparation is always outside active attempt time.
- `wallMs`: active attempt wall time, measured by proctor's monotonic clock starting at the exact instant `<out-dir>/CLOCK_STARTED` is written (immediately before spawning `--agent-cmd`, or immediately before printing handoff to an external agent).
- `gameTimeMs`: in-game elapsed clock (`OS.currentElapsedTime`) reported by `bench.judge` on last available snapshot (best-effort final `bench.judge` after run ends).

## 4. Aggregation (`proctor.py aggregate`)

`python3 scripts/proctor.py aggregate <dir-or-result.json>... [--out-dir <dir>]` scans `result.json` files recursively and writes `summary.json` + `summary.md`.

- Buckets group by **`(runner, agentLabel, modelLabel, knowledge, observation, skipIntro, goal)`** — they **never** mix different runners, agent harnesses, models, knowledge levels, observation modes, skipIntro modes, or goals.
- For each bucket it computes:
  - `n` = count with `inPassRateDenominator == true` (infra_error excluded); `totalResults` = all result files in bucket.
  - `passRate = successes / n` (pass@1).
  - `wilson95` = two-sided 95% Wilson score interval `[low, high]` (`None` when `n == 0`).
  - `meanScore`, `medianWallMs`, `statusCounts` (including `infra_error` count so excluded failures are visible).

## 5. Why `runner` and `agentLabel` matter (Skill edition vs main framework)

- Main framework (`RunController`): player is a jailed `pi --mode rpc` child with `--no-tools` and an allowlist extension (`hn_*` tools only). It measures **a model inside a strict tool cage**.
- Skill edition (`runner: "skill-edition"`): your own agent (Claude Code, Codex, Cursor, custom harness, etc.) **writes its own client tools** against the bridge wire protocol and drives the game through them. The agent's system prompt, self-built tools/automation, context management, planning habits, and model all contribute. It measures **your end-to-end agent system on Hacknet** (including its ability to build tooling), not a bare model in our pi jail.
- Therefore:
  - Keep `agentLabel` specific (e.g. `claude-code`, `codex-cli`, `my-react-agent-v2`) and `modelLabel` exact (e.g. `claude-sonnet-4-6`, `deepseek-v4.1-flash-1214`).
  - **Do not merge Skill-edition rows into the pi-jail leaderboard without labeling `runner`** — `proctor.py` writes `"runner": "skill-edition"` in every `result.json` and buckets by it automatically.
  - L0 rule compliance in Skill edition (`cheatsheet.md` not read, game XML saves not read) is prompt-enforced unless you run the agent inside an OS filesystem sandbox — see `README.md` Threat Model. For strict L0 comparisons, sandbox the agent so game `documents/` saves and `references/` are not readable by its shell.

## 6. Tamper-evident trajectory chain and result receipt

Every run produces a commit–reveal receipt scheme (`integrity.scheme == "hmac-sha256-chain-v1"`, stdlib `hashlib`/`hmac` only):

- **Seed and pre-clock commitment**: proctor generates a random 32-byte hex `seed` in memory (never written to any file). It writes `<out-dir>/run-commit.txt` containing `commitSha256 = sha256("HNB-COMMIT-v1:" + seed_hex)` before setup finishes and before the clock starts, and sets `chainHead = sha256("HNB-CHAIN-GENESIS-v1:" + seed_hex)`.
- **Chained `judge.jsonl`**: each judge sample is serialized once as compact UTF-8 JSON (`ensure_ascii=False, separators=(",", ":")`), `body`, and chained as:
  `chain = HMAC_SHA256(key=bytes.fromhex(seed_hex), msg=ascii(chainHead_hex + "\n") + body_utf8).hexdigest()` (where `\n` is a single LF byte `0x0A`)
  The written line is `body` with `,"chain":"<chain>"` appended before its closing `}`. Proctor also appends a terminal verdict record `{"event":"terminal","status":...,"stopReason":...,"wallMs":...}` into the chain before closing `judge.jsonl`, and stores the final `chainHead` in `result.json`.
- **`resultMac`**: `result.json` carries `integrity.commitSha256`, `integrity.chainHead`, and `integrity.resultMac = HMAC_SHA256(key=bytes.fromhex(seed_hex), msg=b"RESULT\n" + canonical_json_bytes).hexdigest()`, where `b"RESULT\n"` ends with a single LF byte `0x0A` and `canonical_json_bytes` is the UTF-8 encoding of `json.dumps(result_without_integrity, sort_keys=True, separators=(",", ":"), ensure_ascii=False)` (the full `result.json` object excluding its top-level `"integrity"` field).
- **Delayed seed reveal**: `HNB_RECEIPT_SEED=<64-hex> HNB_RECEIPT_COMMIT=<sha256>` is printed to **proctor stdout only at proctor exit** (both on normal completion and on early `setup_failed` exit). During the match the player cannot compute valid chain links or `resultMac` without this seed.
- **Offline verification**:
  `python3 scripts/proctor.py verify --run-dir <out-dir> --seed <HNB_RECEIPT_SEED>` (or env `HNB_RECEIPT_SEED`).
  Exit `0` prints `{"ok": true, ...}` only if all of the following hold:
  1. `commitSha256` matches `result.json.integrity.commitSha256` (and `run-commit.txt` if present);
  2. every `judge.jsonl` line's HMAC matches the exact on-disk byte slice before `,"chain":"` in sequence (uses exact bytes, so no float/formatting reserialization ambiguity), and the final chain equals `result.json.integrity.chainHead` (detects mid-chain edits, insertion, deletion, reordering, and tail truncation);
  3. recomputed `resultMac` matches `result.json.integrity.resultMac`.
- **Threat boundary (explicit)**: detects mid-run forgery without `seed` and post-run edits to `result.json` or `judge.jsonl`. It **cannot** cryptographically stop an attacker with full control of the host filesystem and proctor stdout log from fabricating a whole new consistent `(commit, judge.jsonl, result.json, seed)` tuple *after* proctor exits. For adversarial remote benchmarking where proctor and player share a machine, run proctor on a trusted host or container and collect proctor stdout on the trusted side.
