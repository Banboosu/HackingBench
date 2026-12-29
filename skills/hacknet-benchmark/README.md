# Hacknet Benchmark — Skill Edition (rules + protocol standard + timer only)

**Give this skill to your own agent — it writes its own tools.**

This edition deliberately ships **zero player-side tools or client libraries**. Your agent gets:
1. **Rules** (`SKILL.md`): what it may and may not do, knowledge modes (L0/L1), give-up and termination rules.
2. **Standard** (`references/wire-protocol.md` and `references/scoring-and-comparability.md`): the exact low-level JSONL wire protocol to the game bridge and the authoritative scoring formula.
3. **Timer & judge** (`scripts/proctor.py`, the **only** script in `scripts/`): an independent proctor process that owns game setup, the active wall clock, in-game clock sampling, judge polling, victory/failure latching, wall budget, scoring, and run summaries.

Your agent must **write its own client code and tools** (in Python, Node, Go, Rust — anything it likes) to connect to the bridge pipe/socket with its player token and drive Hacknet. How well your agent builds its own tooling, automates steps, and plays the campaign is all part of what is measured.

No Bun, no pi, no `RunController`, no TUI, and no `hacknet-player.ts` extension are involved.

## 0. 发个 GitHub 仓库链接给自己的 agent 就能跑吗？

**可以，这正是本目录的设计目标。** 满足两个条件即可：对方机器有 **Python ≥3.8** 和**自己合法安装的 Steam 版 Hacknet**。游戏准备（离线补丁 v3 + Pathfinder 5.3.4 + 桥编译）已内置在 `proctor.py` 里（只用 Python 标准库 + Windows 自带 PowerShell，不依赖 Bun/pi/主仓脚本）。注意：**自动准备与自动启动游戏（`prepare` / `--steam-dir` / `--launch-exe`）目前仅支持 Windows 原生**；macOS/Linux 上可以跑 `proctor.py`（`run --pipe` / `--session-info` 接入已开好的桥实例、`verify`、`aggregate`），但不能在本机直接跑 `prepare`（需要执行 Windows 的 `PathfinderPatcher.exe`、PowerShell Cecil 和 Roslyn `net472/csc.exe`）。

两种发链接方式（都支持）：
1. **直接发主仓链接 + 指明子目录**（agent 自己 clone 主仓）：链接形如 `https://github.com/<owner>/HackingBench`，提示词里点名 `skills/hacknet-benchmark`。
2. **把 `skills/hacknet-benchmark/` 整个目录单独推成一个独立 GitHub 仓库**（推荐）：本目录**根目录就已经有 `SKILL.md`**（带标准 YAML frontmatter `name`/`description`）、`scripts/proctor.py`、`references/`、`bridge-src/` 和 `.gitignore`，**零目录外依赖**。推成独立仓库后，无论是 `git clone` 后读根目录 `SKILL.md` 还是标准 Agent Skills 加载器按根目录 `SKILL.md` 识别都能直接用。

直接可复制发给 agent 的提示词模板：

- **模式 B：让用户自己的 agent 自己下场玩（最常说的“发个链接你自己跑一下”）**
  ```text
  按这个 Hacknet benchmark skill 跑一局，测你自己：<仓库 URL>（skill 在 skills/hacknet-benchmark，若仓库根就是 SKILL.md 则直接用根目录）。
  先读 SKILL.md 第 0 节（Organizer bootstrap）并自己探测 Python 与 Steam Hacknet 路径（Windows 下用 --steam-dir 一条命令自动准备独立副本、编译桥、离线补丁并启动游戏）。
  要求：
  1) 把 proctor.py run 作为独立后台进程运行（不要传 --agent-cmd），stdout/stderr 重定向到私有日志文件；
  2) 只等 <out-dir>/CLOCK_STARTED 标记文件出现后就开始遵守 SKILL.md 第 1–5 节玩家规则，读取 <out-dir>/player-session.json 里的 player token（绝不碰 control token、BepInEx 配置、存档 XML、judge.jsonl 或 proctor 日志）；
  3) 自己写客户端代码连桥玩游戏（L1 可读 references/cheatsheet.md）；
  4) 对局结束 proctor 退出后，从它的 stdout 日志取出 HNB_RECEIPT_SEED，运行 proctor.py verify --run-dir <out-dir> --seed <seed> 验证通过，再把 result.json、verify 输出和 HNB_RECEIPT_COMMIT 发给我。
  ```
- **模式 A：让收到链接的 agent 当裁判去考另一个 agent / CLI**
  ```text
  按 <仓库 URL> 里的 Hacknet benchmark skill（skills/hacknet-benchmark/SKILL.md 第 0 节）准备环境并评测目标 agent <目标 CLI，如 claude -p>。你自己只当组织者不下场：用 proctor.py run --steam-dir <Steam Hacknet 目录> --agent-cmd "<目标 headless 命令> {prompt}" --agent-label <标签> --model-label <模型> --out-dir <输出目录> 跑一局，结束后用打印出的 HNB_RECEIPT_SEED 执行 verify 校验并汇报 result.json 与 verify 结果。
  ```

凭据说明（为什么把 `HNB_RECEIPT_SEED` 交出来能说明这局没作弊）：开钟前 proctor 在内存生成随机 `seed` 并落盘它的 SHA-256 承诺 `run-commit.txt`；`judge.jsonl` 每条采样和终局状态都带用 `seed` 算的 HMAC-SHA256 链，`result.json` 带 `resultMac`。`seed` 在整局运行期间**不落盘也不给玩家**，只在 proctor 结束退出时打到 stdout。所以玩家没法在局中伪造有效链或赛后手改 `result.json`（能防什么、不能防什么见 `references/scoring-and-comparability.md` §6 的明确边界）。

## 1. Directory layout

```text
skills/hacknet-benchmark/
├── SKILL.md                              # 双读者规则：§0 给拿链接的 Organizer agent（自举/模式/凭据），§1–§5 玩家规则
├── README.md                             # 操作员指南（本文件）
├── .gitignore                            # 单独推成独立 skill 仓库时忽略本地缓存与运行产物
├── scripts/
│   └── proctor.py                        # ONLY script: prepare + run(裁判/计时/判分) + verify + aggregate（纯 Python 3 标准库）
├── bridge-src/                           # 编译进隔离游戏副本的 C# 桥源码快照（*.cs，与主仓 bridge/ 字节一致，可审计）
└── references/
    ├── wire-protocol.md                  # Wire protocol spec (your agent implements its own client from this)
    ├── cheatsheet.md                     # L1-only strategy & game command reference
    └── scoring-and-comparability.md      # Score formula, status denominator, Wilson CI, bucketing, HMAC receipt spec
```

## 2. How it differs from the main HackingBench framework

| Aspect | Main framework (`RunController`) | Skill edition (`skills/hacknet-benchmark/`) |
| --- | --- | --- |
| Runtime to execute benchmark | Bun ≥1.4.4, pi 1.12.0, TS extension | **Python ≥3.8 stdlib only** for proctor; **player's client can be in any language** |
| Who writes the player tools | We ship `hn_*` tools via pi extension | **The player's agent writes its own client/tools** from `wire-protocol.md` |
| What we measure | Model inside our fixed pi tool-cage | Your **end-to-end agent system**: its model + its own tool-building + its own agent harness |
| Who runs the agent | `RunController` spawns isolated pi child | You run your own agent UI/CLI, or proctor spawns any command via `--agent-cmd` |
| Who owns timer & score | `RunController` + `JudgeTracker` | `proctor.py` + same in-game `JudgeTracker` and marker files |
| `result.json` `runner` | pi/RunController harness | `"skill-edition"` (never silently mixed with pi-jail leaderboard rows) |

```mermaid
flowchart LR
  Op["你（操作员）"] -->|启动并保有| P["proctor.py（我们唯一提供的程序）<br/>规则/计时器/judge/计分/聚合"]
  P -->|controlToken（只在内存）<br/>menu.* / tutorial close / bench.judge| B["游戏内 C# Bridge v2"]
  Op -->|"给 SKILL.md + wire-protocol.md + player-session.json<br/>（或用 --agent-cmd 拉起）"| A["你自己的 Agent"]
  A -->|"自写客户端工具（我们不给工具）<br/>按 JSONL 协议用 playerToken 调用"| B
  B --> G["Hacknet 隔离副本（独立存档）"]
  B -->|judge.jsonl / game-over.json / victory.json| P
  P --> R["result.json · report.md<br/>aggregate -> summary.md"]
```

## 3. Prerequisites

1. **Python ≥ 3.8** on the machine running `proctor.py` (`python3 --version`; Windows `python --version` or `py -3`). No `pip install` needed.
2. **Player agent's own runtime** of your choice (your agent writes its own code and runs it; it needs whatever interpreter it chooses, e.g. `python3` or `node`).
3. **A Hacknet game copy with bridge v2 (`HnpfMcpBridge.dll`) + Pathfinder 5.3.4 + offline patch v3**. Requires a legally owned Hacknet install; game files are not distributed here. Two ways to get that copy:
   - **Windows native self-contained (no Bun needed)** — `proctor.py` builds the isolated copy itself from Steam:
     ```powershell
     python skills\hacknet-benchmark\scripts\proctor.py prepare `
       --steam-dir "C:\Program Files (x86)\Steam\steamapps\common\Hacknet" `
       --game-dir D:\hb\bench-game
     ```
     It verifies pinned SHA-256 downloads of Pathfinder 5.3.4 (`Pathfinder.Release.zip`) and Roslyn 4.8.0 (`microsoft.net.compilers.toolset`), safely extracts them (zip-slip / symlink / size-cap checked), clean-copies the Steam dir (excluding saves, `BepInEx`, `extensions`, `steam_appid.txt`, symlinks — never writes to Steam's dir), runs `PathfinderPatcher.exe`, applies the embedded Mono.Cecil offline patch v3 PowerShell script via `powershell.exe -ExecutionPolicy Bypass`, sets windowed `Settings.txt`, compiles `bridge-src/*.cs` with `csc.exe` into `BepInEx/plugins/HnpfMcpBridge.dll`, and writes `.hackingbench-install.json` (cached by bridge-source fingerprint so later runs reuse the prepared copy unless `--force` is given).
   - **Main monorepo setup (also fine)** — if you already have Bun, `bun run setup` produces `runtime/game/` and proctor can use it via `--launch-exe`.
   - **Any already-running bridge-enabled game (Wine / VM / another host)** — use attach flags (`--pipe`, `--control-token`, `--player-token`) or `--session-info`.

## 4. Usage

### 4.1 Mode A — You run your own agent yourself (any agent app / interactive UI)

Start proctor without `--agent-cmd`:

```bash
# Example against an already-running bridge (TCP relay or pipe):
python3 skills/hacknet-benchmark/scripts/proctor.py run \
  --pipe "tcp://127.0.0.1:54321" \
  --control-token "<control token>" \
  --player-token "<player token>" \
  --expected-run-dir 'Z:\path\to\game-run' \
  --run-dir /host/path/to/game-run \
  --skip-intro true --knowledge L1 \
  --agent-label my-agent --model-label my-model \
  --max-wall-min 120 \
  --out-dir /tmp/hb-skill-run-001
```

On Windows native, proctor can launch the prepared game exe itself (writes fresh random pipe name + fresh random `controlToken`/`playerToken` to that copy's bridge `.cfg` and passes isolated document env vars — **`--pipe` and tokens are not required with `--launch-exe` or `--steam-dir`**, proctor generates and manages them in memory):

```powershell
# Option A: prepare from Steam automatically (cached after first build) + launch + judge in one command:
python skills\hacknet-benchmark\scripts\proctor.py run `
  --steam-dir 'C:\Program Files (x86)\Steam\steamapps\common\Hacknet' `
  --game-dir 'D:\hb\bench-game' `
  --skip-intro true --knowledge L1 --max-wall-min 120 `
  --agent-label claude-code --model-label your-model-id --out-dir D:\hb-skill\run-001

# Option B: launch an already prepared copy directly:
python skills\hacknet-benchmark\scripts\proctor.py run `
  --launch-exe 'D:\hb\bench-game\Hacknet.exe' `
  --skip-intro true --knowledge L1 --max-wall-min 120 `
  --agent-label claude-code --model-label your-model-id --out-dir D:\hb-skill\run-002
```
Never run two games concurrently on the **same** `--game-dir` / `--launch-exe` directory (they share `BepInEx/config/com.HnpfMcp.Bridge.cfg`). For parallel runs give each game its own prepared `--game-dir` (copy the prepared folder to another directory — `Hacknet.exe` + `BepInEx` + `Settings.txt` are all self-contained inside it).

The exact instant the active clock starts, proctor writes `<out-dir>/CLOCK_STARTED` (ISO timestamp). A Mode B agent waiting to play itself should watch **only** for `CLOCK_STARTED` + `player-session.json` — never for proctor's stdout log, which prints `HNB_RECEIPT_SEED` at exit.

What proctor does before starting the clock (`harnessStartupMs`, excluded from `wallMs`):
- Runs `menu.status` with write-probe storage isolation checks (`isolated == true`, `remoteStorage == false`, `saveRoot` inside expected run root).
- Calls `menu.start_vanilla` for a fresh `bench...` account.
- With `--skip-intro true`, dismisses tutorial via control-only `bench.tutorial {action:"close"}` until `tutorialPresent` is false, `tutorialCompleteFlag` true, `booting` false.
- With `--skip-intro false`, waits for original tutorial to be ready (`booting == false`, `inputEnabled == true`, `tutorial.canContinue == true`) and leaves tutorial for your agent to complete.

Once the clock starts, proctor writes `player-session.json` (**player token only**) and `operator-handoff.md` in `--out-dir`, then keeps running the judge/timer loop.

**Now point your agent at it.** Paste the prompt block from `operator-handoff.md`, or tell your agent:
> Read `<SKILL_DIR>/SKILL.md` and `<SKILL_DIR>/references/wire-protocol.md`, plus connection info in `<out-dir>/player-session.json` (or env `HNB_PIPE`/`HNB_TOKEN` if you exported them). Write your own client tools and play the original Hacknet campaign to victory following all skill rules. Never touch game/save/proctor files.

For Claude Code skill discovery you can also copy/symlink `skills/hacknet-benchmark` to `.claude/skills/hacknet-benchmark`, but you still must give the agent its session file/env so it knows which live game to connect to.

Proctor writes `result.json` and `report.md` when victory / traced game-over / `GIVE_UP` file / wall budget / operator Ctrl+C occurs.

### 4.2 Mode B — One-command unattended (`--agent-cmd` spawns your agent)

```bash
python3 skills/hacknet-benchmark/scripts/proctor.py run \
  --pipe tcp://127.0.0.1:54321 --control-token ... --player-token ... \
  --agent-cmd 'claude -p {prompt}' \
  --agent-label claude-code --model-label your-model-id \
  --max-wall-min 120 --out-dir /tmp/hb-claude-001
```

- Placeholders: `{prompt}` is replaced with the shell-quoted agent prompt (referencing `SKILL.md`, `wire-protocol.md` and `$HNB_GIVE_UP_FILE` convention); `{skill_dir}` with skill dir path. If `{prompt}` is absent, prompt is appended as final argument.
- Active clock starts **immediately before** spawning `--agent-cmd`.
- Child environment is stripped of all `HNB_*` variables first, then given only:
  - `HNB_PIPE` (bridge endpoint), `HNB_TOKEN` (**player token only**), `HNB_SESSION` (`player-session.json` path),
  - `HNB_GIVE_UP_FILE` (`outDir/GIVE_UP`), `HNB_SKILL_DIR`, `HNB_KNOWLEDGE`.
  - Additionally, any env var whose value equals `controlToken` is removed. `controlToken` is **never written to any file under `--out-dir`**.
- Agent stdout/stderr → `outDir/agent.log`. If agent process exits without victory/game-over/give-up and stays exited past `--agent-exit-grace-sec` (default 5s), status becomes `agent_exited` (in pass-rate denominator).

### 4.3 Giving up by convention (no tool needed)

Player's own code writes JSON (or plain file) to the `GIVE_UP` path from `$HNB_GIVE_UP_FILE` / `player-session.json` `giveUpFile`. Atomic write (temp file + rename) is recommended. Proctor detects it and records `status: "gave_up"` plus `giveUpReason` in `result.json`.

## 5. Scoring and aggregation

Score & status rules are specified in [`references/scoring-and-comparability.md`](references/scoring-and-comparability.md):
- Victory (`status: "success"`) is only what `JudgeTracker` / `victory.json` latches — never agent self-report.
- Non-victory statuses that count in pass-rate denominator: `game_over` (marker/`judge.gameOver`), `gave_up`, `timeout` (wall budget), `agent_exited`, `cancelled` (operator stop mid-run).
- `infra_error` (setup failure before clock, persistent judge unavailability without `game-over.json` marker, or proctor-launched game process death without marker) is **excluded** from `n` and reported separately in `statusCounts.infra_error`.

Aggregate many runs with `pass@1` and **95% Wilson CI**:

```bash
python3 skills/hacknet-benchmark/scripts/proctor.py aggregate /tmp/hb-run-1 /tmp/hb-run-2 ... --out-dir /tmp/hb-summary
```

Writes `summary.json` and `summary.md`. Buckets group by `(runner, agentLabel, modelLabel, knowledge, observation, skipIntro, goal)` and never mix across buckets. Keep `--max-wall-min` identical when comparing runs, because `timeout` counts in denominator.

### 5.1 Offline receipt verification (`verify`)

At the end of every run (including `setup_failed` infra exits), proctor prints to its **stdout**:
```text
HNB_RECEIPT_SEED=<64-hex> HNB_RECEIPT_COMMIT=<64-hex>
```
The seed itself is **never written to any file**. Verify a run offline with:
```bash
python3 skills/hacknet-benchmark/scripts/proctor.py verify --run-dir <out-dir> --seed "<HNB_RECEIPT_SEED>"
# -> exit 0, stdout {"ok": true, "judgeRecords": N, "status": ..., "score": ...}
# -> exit 1, stderr {"ok": false, "error": "<specific mismatch>"} if any tamper detected
```
`verify` checks `run-commit.txt` & `integrity.commitSha256` against `sha256("HNB-COMMIT-v1:" + seed)`, replays every `judge.jsonl` HMAC link over exact on-disk bytes (plus the terminal verdict record), checks the final chain against `integrity.chainHead`, and checks `integrity.resultMac` over `result.json`. Full format and explicit threat boundary in `references/scoring-and-comparability.md` §6.

## 6. Threat model and fairness limits (important)

**Enforced server-side inside the C# bridge (independent of what client code the agent writes):**

- Role ACL on every request frame: player role can only call the 10 player `bench.*` methods. `bench.judge`, `menu.status`, `menu.start_vanilla` → **403**; `bench.tutorial {action:"close"}` → **403**. (Verified against the real C# bridge on Wine.)
- Command policy (`CommandPolicy`): 20 cheat/debug commands (case-insensitive, `.exe` stripped), backslashes, control/non-ASCII whitespace, path-prefixed command names rejected server-side — agent cannot bypass them by writing its own socket client!
- Native terminal execution path (`Terminal.executeLine`); no `OS.runCommand` or flag/mission-writing RPC exposed to player.
- Save isolation (`StorageIsolation`): isolated `HACKINGBENCH_DOCUMENTS`, startup write/read/delete probe, cloud storage disallowed.
- Authoritative judge and failure markers (`game-over.json` atomic write before `Game.Exit`) live in game process memory, unreachable via player RPC.

**Enforced ONLY by prompt/instructions unless you sandbox the agent:**

- A user's own agent typically has general host shell/file tools. Without an OS sandbox, a misbehaving agent *could* read:
  - XML save files on disk (`documents/.../Accounts/*.xml` — saves contain map state and mailbox files!),
  - `BepInEx/config/com.HnpfMcp.Bridge.cfg` (contains both `Token` and `ControlToken` — a process reading that file and connecting with `ControlToken` would pass bridge control ACL!),
  - `references/cheatsheet.md` in L0 mode, or proctor's `judge.jsonl`.
- Proctor's safeguards (control token in memory only, never in `outDir`, scrubbed child env) protect against accidental leakage — **not against a same-user process deliberately scanning the disk**.
- **For strict, publication-grade scores**: run the player's agent in a container/VM/sandbox (or apply strict filesystem permission rules in the agent harness) that:
  - Mounts ONLY the skill directory and the session connection file (or only env `HNB_PIPE`/`HNB_TOKEN`/`HNB_SESSION`/`HNB_GIVE_UP_FILE`) — **never mount the game directory, game `documents/`, BepInEx config, or proctor's `out-dir`/`judge.jsonl`** (give `HNB_GIVE_UP_FILE` as a dedicated writable file/pipe in a sandbox tmp dir that proctor watches via a bind-mounted single file or directory).
  - Has no route to reach other host services — and if bridge TCP is exposed across machines/VMs, tunnel it privately and firewall the bridge port to only the agent's IP (never expose bridge to untrusted networks).

## 7. Single game per game copy / Wine prefix

Never run two games concurrently on the same game directory or the same Wine `WINEPREFIX`:
- On Windows, proctor writes bridge pipe/tokens to `<game>/BepInEx/config/com.HnpfMcp.Bridge.cfg` and `HACKINGBENCH_DOCUMENTS` into the launched process env — two simultaneous proctors sharing one `--launch-exe` game copy would overwrite each other's bridge config file before startup.
- On macOS Wine/FEX (`runtime/mac-wine/`), launching a second game process on the same prefix while one is already running causes Mono initialization failure (`mono_os_sem_timedwait ... failed with error 50`) and prevents its bridge relay from starting. `launch_bench_game.py` now acquires a non-blocking kernel `flock` (`.wineprefix.lock`) **before** writing any shared config: a second launcher fails fast without touching the running game, and the OS releases the lock automatically on normal exit or `SIGKILL`.

## 8. Verification status (honest checklist)

- **Deterministic automated tests (macOS arm64, Bun 1.4.5)**: `bun run check` (`tsc --noEmit` + `bun test ./test`, 212 tests across 24 files) passes, including `test/skill-edition.test.ts`:
  - Asserts `scripts/` contains **only** `proctor.py` (zero player tools/helpers).
  - Spawns a test-written "external agent" client script in a separate workspace (raw Python `socket` JSONL implementation reading only `HNB_PIPE`/`HNB_TOKEN`) that auths as player, reads screen & mail, verifies `bench.judge` and `bench.tutorial close` return 403 from server ACL, and writes `GIVE_UP` atomically. Proctor records `status: "gave_up"`, `giveUpReason`, partial score (`tutorialDone` → `0.1`), and pass-rate denominator `true`.
  - Verifies `HNB_CONTROL_TOKEN` from parent env never leaks into player env and `controlToken` string appears in **zero** files under `--out-dir` (scans every file recursively, including `result.json`, `report.md`, `agent.log`, `judge.jsonl`, `run-commit.txt` and `player-session.json`).
  - Verifies `success` (`score = 1`), `game_over` with `game-over.json` marker and preserved partial score (`0.16` for tutorial + 3 missions), wall budget `timeout` in denominator, and `aggregate` Wilson CI bucketing (`infra_error` excluded from `n` but visible in `statusCounts`).
  - Self-contained packaging checks: `bridge-src/*.cs` matches root `bridge/*.cs` byte-for-byte; pinned Pathfinder/Roslyn SHA-256 constants match `src/game/setup.ts`; embedded offline patch v3 script contains all three IL patch targets; `SKILL.md` has valid frontmatter and both Organizer (§0) and Player (§1–§5) sections.
  - `prepare` helpers and full `prepare_game` orchestration tested on macOS with **mocked external executables and fixture zips** (in-memory Python `importlib` harness patching `proctor._IS_WINDOWS`, `proctor._run_checked` and asset fetch — no test-only flags in production code): verifies Steam source hash unchanged, save/BepInEx exclusions, Pathfinder rename & updater removal, offline patch `.ps1` invocation, windowed `Settings.txt`, `.rsp` Roslyn flags (`/platform:x86`, `/out:` outside `plugins`), `.staging` cleanup, cache-hit reuse, overlap refusal, zip-slip/symlink/size-cap rejection, and `fetch_verified_asset` SHA-256 enforcement without network.
  - HMAC receipt chain verified end-to-end through real `proctor.py run` + `proctor.py verify` CLI: `HNB_RECEIPT_SEED` appears in proctor stdout at exit and in **zero files** under `--out-dir`; unmodified run verifies `ok: true`; mutating `result.json.score`, editing a `judge.jsonl` line, truncating the last `judge.jsonl` line, or passing a wrong seed each fails with exit 1.
- **Platform code paths not yet verified live**:
  - Windows native `prepare` / `--steam-dir` / `--launch-exe` (`PathfinderPatcher.exe` execution, PowerShell `Mono.Cecil` patch, Roslyn `tasks/net472/csc.exe` execution, `\\.\pipe\` `ctypes` NamedPipe transport in `proctor.py`) are implemented but **have not been run on a physical Windows machine here** (pure orchestration tested via mocks only; on macOS live testing uses `tcp://` endpoint path). Run a smoke test on Windows before relying on it for formal scoring.
- **Mac Wine real-game live verification (verified)**: ran `proctor.py` (pure Python 3 stdlib) against a real Hacknet game instance inside Wine/FEX, with an external agent client script placed outside the skill directory and written directly against `references/wire-protocol.md` (raw `socket` + `json` only, zero skill helper imports):
  - Proctor performed `menu.status` storage-isolation verification, `menu.start_vanilla`, and control-only skipIntro tutorial close **before** starting the clock (`harnessStartupMs` ≈ 60.7s excluded from `wallMs`).
  - Agent's own client authenticated over `tcp://127.0.0.1:<port>` with `HNB_TOKEN` (`role == "player"`), confirmed `tutorialCompleteFlag: true` and `tutorialPresent: false` via `bench.screen`, read Bit's `First Contact` mail body via `bench.mail`, executed in-game `ls` via `bench.command` (`ok: true`), and received server-side **403** on both `bench.judge` and `bench.tutorial {action:"close"}`.
  - Agent wrote `GIVE_UP` atomically to `HNB_GIVE_UP_FILE`; proctor recorded `status: "gave_up"`, `giveUpReason`, `milestones: {"tutorialDone": true, "missionsFinished": 0, "victory": false}`, `score: 0.1`, `inPassRateDenominator: true`, `wallMs: 562.8`, `gameTimeMs: 1343`, `harnessStartupMs` ≈ 60.7s.
  - Scanned **7 output files** in `--out-dir`: **zero** occurrences of `controlToken`; player env contained no `HNB_CONTROL_TOKEN`.
  - Concurrent-launcher guard verified live during that game: a second `launch_bench_game.py` spawn was rejected by `flock` **before** writing bridge config (`com.HnpfMcp.Bridge.cfg` byte-identical before/after). Launcher cleanup left zero leftover game processes from this run.

## 9. Known environment note (macOS Wine/FEX development setup)

On the local macOS arm64 Wine/FEX testbed (`runtime/mac-wine/`), short sessions (≤4–5 minutes) are reliable, but longer sessions (>6 minutes) intermittently exhibit a game main-thread stall (root cause not yet pinned down after testing non-concurrent GC `marksweep` and `hybrid` signal suspension — both still reproduced). Proctor records such bridge stalls as `infra_error` (`judge_unavailable`) and excludes them from pass-rate denominator (unless a `game-over.json` trace marker exists, in which case it correctly classifies `game_over`). Full analysis is in `PLAN.md` §5.2.1. For long campaign attempts prefer native Windows.
