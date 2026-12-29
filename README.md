# HackingBench

一个 Windows 本地工作台，让大模型在**受限工具环境**里游玩 Hacknet 原版战役，并记录通关率、用时、工具调用和 token 统计。

玩家模型只能通过专为 Hacknet 设计的 `hn_*` 工具与游戏内终端、邮件、任务板交互；它没有宿主机 shell、文件读写或网络工具，也无法直接读写游戏内部状态或 Flag。运行与日志基于 **pi-coding-agent 1.12.0** 和项目自带的 **C# 游戏内桥接插件**（桥接协议 v2）。

> [!IMPORTANT]
> **当前状态：实验性基准，非正式排行榜。**
> - **仅支持 Windows 实机游玩。** macOS / Linux 上可运行单元测试、UI 预览和模拟测试，不能启动游戏实机跑分。
> - 桥接 v2、离线补丁 v3 和 pi 1.12.0 已在 macOS 上通过类型检查、191 个单元/集成测试（含真实子进程强杀恢复）、真实 pi 1.12.0 进程闭环 smoke，以及 C# 编译与 IL 结构检查。
> - **尚未在 Windows 实机重跑 v2 桥接的游戏 GUI 流程，也尚未用真实模型完整通关原版战役校准胜利判定。** 当前结果不能作为正式模型排名。
> - 这是**工具隔离与进程卫生方案，不是操作系统沙箱**。详见 [SECURITY.md](SECURITY.md)。

相关文档：
- [SECURITY.md](SECURITY.md)：安全边界、防护清单与强隔离部署建议。
- [PLAN.md](PLAN.md)：当前架构原理、关键设计取舍、验证矩阵与后续路线图。

---

## 1. 快速开始

### 环境要求

| 依赖 | 要求 |
| --- | --- |
| 操作系统 | Windows 10 / 11（x64，原生环境，**不要用 WSL**） |
| Bun | Windows 原生 **Bun ≥ 1.4.4**（`bun --version` 确认；WSL 内的 Bun 会被拒绝） |
| 游戏 | 合法安装的 Steam 版 **Hacknet**。检测到 `Content/DLC` 时保留 Labyrinths 文件，但当前目标与评分只针对原版战役 |
| pi | **无需全局安装**。项目锁定 `pi 1.12.0` 并自动安装到 `node_modules`；也可用 `/config piExecutable` 指定外部 Windows `pi.exe` |
| 终端 | 推荐 Windows Terminal + PowerShell 7，窗口至少 **100×32** |

### 启动

```powershell
cd D:\path\to\HackingBench
.\start.ps1
```

`start.ps1` 会校验 Windows 原生 Bun 版本、按锁文件安装依赖（`--frozen-lockfile --ignore-scripts`）并启动 TUI。

- **如果提示禁止运行脚本**（ExecutionPolicy），只对这一次进程放行，不改系统策略：
  ```powershell
  pwsh -NoProfile -ExecutionPolicy Bypass -File .\start.ps1
  ```
- **也可以手动启动**：
  ```powershell
  bun install --frozen-lockfile --ignore-scripts
  bun run start
  ```
- 不需要执行 `git submodule update`。仓库里的 `vendor/hnpf-mcp` 子模块仅作历史协议参考，编译和运行都不依赖它。

### 不想配游戏？先看安全预览

```powershell
bun run demo          # 进入真实原生 TUI，但 /start 跑的是本地模拟，不启动游戏、不联网计费
bun run start --demo --headless
```

`demo` 模式的结果只用于界面预览，**永远不会写入真实成绩总表或排行榜**。

### 不想用本工作台框架？用 Skill 版让自带 agent 自己写工具跑

如果你不想用本项目的 `RunController`、pi RPC 子进程、TUI 或 `hacknet-player.ts` 扩展，而是想**用自己的 agent（Claude Code、Codex、Cursor、OpenCode、自研脚本等）直接跑 Hacknet benchmark**，看独立技能目录 **[`skills/hacknet-benchmark/`](skills/hacknet-benchmark/README.md)**——它设计成了 **“把 GitHub 仓库链接发给自己的 agent，agent 自己准备环境、起计时裁判、自己写客户端下场跑”** 的形态：

- **发链接怎么跑**（前提：被发链接的机器有 Python ≥3.8 和 Steam 正版 Hacknet；全自动自举 `prepare`/`--steam-dir`/`--launch-exe` 目前**仅支持 Windows 原生**）：
  - **让 agent 自己下场考**（用户直接把仓库链接丢给自己的 agent）——直接发这句话给它：
    > 克隆并按这个仓库里的 Hacknet benchmark skill 自举跑一局，测你自己：先读 `<skill>/SKILL.md` 第 0 节（Organizer bootstrap），用 `proctor.py run --steam-dir ...` 在后台独立进程起裁判（不要传 `--agent-cmd`），等 `<out-dir>/CLOCK_STARTED` 出现后严格遵守第 1–5 节玩家规则、只用 player token 自己写客户端玩游戏；跑完用 `HNB_RECEIPT_SEED` 调 `proctor.py verify` 验证，并把 `result.json`、验证结果和成绩桶信息汇报给我。仓库：`<你的 GitHub 仓库 URL>`（skill 目录 `skills/hacknet-benchmark`）
  - **让 agent 去考另一个 agent/CLI**：把 `--agent-cmd 'claude -p {prompt}'`（或目标 CLI 的 headless 调用）交给 proctor 拉起即可，你的 agent 只当组织者不当选手。
  - 也可以把 `skills/hacknet-benchmark/` 整个目录原样推到一个**独立 GitHub 仓库根目录**（目录根就已经有 `SKILL.md`、`scripts/`、`references/`、`bridge-src/`、`.gitignore`，零外部依赖），这样发独立仓库链接时连 monorepo 都不用克隆；两种发法都支持。
- **我们不给任何玩家工具脚本**：`scripts/` 里只有唯一的裁判计时器 `proctor.py`（不依赖 Bun、pi 或 RunController，纯 Python 3 标准库即可运行）。游戏准备所需的离线补丁 v3 PowerShell 脚本内嵌在 `proctor.py` 里，可审计的桥源码放在 `bridge-src/*.cs`（与主仓 `bridge/` 保持字节一致，单测强制同步）；Pathfinder 5.3.4 与 Roslyn 4.8.0 按固定 SHA-256 自动下载缓存——Windows 上**不再需要先装 Bun 跑 `bun run setup`**。
- **我们定三样东西**：
  1. **规则**（`SKILL.md`：第 0 节给组织者 agent 的自举规则，第 1–5 节给玩家的红线：禁止读存档/token 配置/作弊命令、L0/L1 边界、结束条件；其中命令黑名单和角色 ACL 由 C# 桥在服务端强制 403）。
  2. **标准**（`references/wire-protocol.md`：原始 JSONL 桥协议规范——你的 agent 按它**自己写自己的客户端和工具**；以及计分公式、`result.json` 状态分母与 `aggregate` pass@1 + Wilson 95% CI 分桶标准）。
  3. **计时器**（`proctor.py` 独占控制 token 于内存，管开局隔离验证、skipIntro 处理、正式开钟墙钟 `wallMs`（同时落 `<out-dir>/CLOCK_STARTED` 标记）、游戏内时间 `gameTimeMs`、judge 独立轮询、`game-over.json`/`victory.json` 权威判定与墙钟预算）。
- **成绩凭据可离线验证（`verify`）**：proctor 在内存里保管一次性 `seed` 并在开钟前写承诺哈希 `run-commit.txt`，`judge.jsonl` 每条记录与终局判定构成 HMAC-SHA256 链，`result.json` 带 `resultMac`；`seed` **从不写盘**，只在 proctor 退出时以 `HNB_RECEIPT_SEED=<hex>` 打印到 proctor stdout。任何人拿 `result.json` + `judge.jsonl` + `run-commit.txt` + `seed` 执行 `proctor.py verify --run-dir <dir> --seed <seed>` 即可离线验证没被局中改日志或事后手改结果（边界详见标准文档 §6：防局中/朴素篡改，不防控制全机文件系统事后整包伪造）。
- 其它快速入口：
  - 非 Windows / 已有桥实例：用 `--pipe` + tokens 或 `--session-info` 接入（`proctor.py` 本身跨平台）。
  - 汇总多次运行：`python3 skills/hacknet-benchmark/scripts/proctor.py aggregate <运行目录...> --out-dir <汇总目录>`。

注意：Skill 版衡量的是**你的端到端 agent 系统**（模型 + 它自己写的工具 + 它自己的 agent 框架），`result.json` 里 `runner` 标为 `"skill-edition"`，与主框架 pi 工具笼成绩分开聚合、不混桶。Windows 自举链路的离线逻辑已做单测（含 mock 全流程），但 **`prepare`/`--launch-exe`/Windows NamedPipe 尚未在 Windows 实机跑过**，首次正式使用前请先在 Windows 跑一次 smoke；非沙箱下同机 agent 的文件读取边界见 [`skills/hacknet-benchmark/README.md`](skills/hacknet-benchmark/README.md) 与 [SECURITY.md](SECURITY.md)。

---

## 2. 第一次配置（5 步）

TUI 上方是状态面板（运行阶段、墙钟/游戏时间、工具与 token 统计、最近动作与观测），下方是原生输入框与斜杠命令。

1. **`/provider` — 配置模型接口**
   可选预设：
   - CommandCode（`openai-completions`）
   - OpenAI（`openai-responses`）
   - Anthropic（`anthropic-messages`）
   - Custom compatible endpoint：自选协议（`openai-completions` / `openai-responses` / `anthropic-messages`）并填写 Base URL。

   菜单里还有 **Refresh model list**（重新拉取模型目录）和 **Manual model ID**（目录拉不到时手动填模型 ID，并指定它是否支持推理）。
2. **`/login` — 保存 API Key**
   `/provider` 配好后，输入框会自动预填 `/login <endpoint-id>`，按回车进入登录提示并输入 Key。输入内容显示为 `*` 遮罩。
   - Key 只保存在项目的 `runtime/controller/auth.json`（明文文件），不读不写全局 `~/.pi/agent`。
   - `<endpoint-id>` 由 Base URL 和协议哈希生成（例如 `endpoint-a1b2c3d4e5f60718`）。**换 Base URL 或协议就是新 endpoint，旧 Key 不会发给新地址**，需要重新 `/login`。
3. **`/model` — 选择模型**
   在原生模型选择器里搜索并选择远端目录里的模型。选完后，工作台会自动把 `contextWindow`、`maxOutputTokens` 和 `thinking` 收敛到该模型支持的范围内。
4. **`/thinking` — 设置思考级别**
   可选项只有当前模型支持的级别。非推理模型只有 `off`；`xhigh` / `max` 只有模型 `thinkingLevelMap` 明确映射时才可选。
5. **（可选）`/config` 与 `/test`，然后 `/start`**
   - `/config`：调整知识水平、图像观测、跳过开场、窗口尺寸等（见下一节）。
   - `/test`：不启动游戏、不带工具，发一条极小的模型请求验证连通性。运行前会弹窗确认，**可能计费**（45 秒超时）。
   - `/start`：真正开始一次尝试。流程为：环境检查 → 必要的 setup（准备/修复游戏副本）→ 启动游戏副本 → 创建全新账号 → 桥接与工具握手 → 把任务交给模型。

> [!NOTE]
> **哪些操作会花钱？**
> 启动界面、环境检测（`/doctor`）、`/setup` 准备游戏、模拟预览（`--demo`）都**不会**发送模型推理请求。
> `/test` 和 `/start` 的开局 preflight（以及随后正式的 `/start` 游玩）**会向模型接口发送请求并可能计费**。

### 输入与权限边界（控制面）

- 在下方输入框直接敲普通文字，**不会发给任何模型**，只会提示你用斜杠命令。
- `!` / `!!` 宿主 shell **已禁用**；控制面进程没有任何文件或 shell 工具，也禁止 `/resume`、`/fork`、`/compact` 等会替换会话的 pi 操作。
- 控制面只使用 `/provider` 配置的 API Key 端点。pi 自带的 OAuth 订阅账号（如 Codex 订阅登录）尚未接入受限 runner，选到时会给出提示且不能用于跑分。

---

## 3. 斜杠命令速查

### 项目命令

| 命令 | 作用 | 备注 |
| --- | --- | --- |
| `/start` | 开始一次受限游戏尝试 | 运行中再次输入会提示先 `/stop`；开跑时会取消正在后台跑的环境检测/doctor |
| `/stop` | 取消当前运行或后台操作，并清理本项目启动的进程 | 只处理自己拥有的进程 PID，绝不按进程名批量杀 Hacknet |
| `/retry` | 在**同一个存活的游戏和内存会话**里恢复暂停的对局 | 仅用于 API/网络错误暂停（`PAUSED`）后；已结束的对局不能用 `/retry` 重开。暂停期间游戏和墙钟仍在走 |
| `/config [字段 [值]]` | 无参数打开菜单；带字段名编辑单项；带值直接修改 | 立即写入 `runtime/bench.json`，**下次 `/start` 生效**；对局运行中或 setup 进行中锁定 |
| `/provider` | 配置接口地址/协议、刷新模型列表、手动输入模型 ID | 运行中锁定；不含 Key 输入 |
| `/test` | 无工具连通性测试（需要先用 `/model` 选好模型） | 弹窗确认后执行，可能计费 |
| `/setup` | 只准备/修复 `runtime/game/` 游戏副本，不启动游戏 | 下载 Pathfinder 5.3.4 与 Roslyn 4.8.0 并编译桥接插件 |
| `/doctor` | 检查 Bun、pi、游戏目录、DLC 与副本状态 | 后台执行，不会覆盖正在进行的对局面板 |
| `/report` | 在界面内显示当前真实成绩汇总 | 同时刷新 `runtime/leaderboard.md` |

### 配合使用的 pi 原生命令

| 命令 | 用途 |
| --- | --- |
| `/login` 或 `/login <endpoint-id>` | 保存指定端点的 API Key |
| `/logout` | 打开列表删除已保存的 Key |
| `/model` | 搜索选择当前端点的模型 |
| `/thinking` | 设置思考级别（仅显示当前模型支持的值） |
| `/settings` | pi 自身的界面设置（**不是** `/config`，改 benchmark 参数请用 `/config`） |
| `/quit` | 退出工作台（退出时会清理本次拥有的游戏与玩家进程） |

### 命令行子命令（不进 TUI 也能用）

```powershell
bun run doctor            # 打印环境 JSON；有 problems 时退出码非 0
bun run setup             # 准备独立游戏副本
bun run start run         # 无头模式直接跑一次真实尝试（使用项目 auth.json 里已存的 Key）
bun run start report      # 从 results.jsonl 生成汇总与 leaderboard.md
bun run start timeline <runDir> [--max-rows N] [--json] [--out file]
                          # 离线复盘某局 events.jsonl 动作时间线（只读、脱敏去 ANSI，不依赖 config/API/游戏）
bun run bench <矩阵.json> --dry-run # 只读预检矩阵配置与 Key（零写入，Mac/Linux 也能跑）
bun run bench <矩阵.json>          # 串行跑批量矩阵；中断后重复执行同一命令即续跑
bun run start --help      # 查看全部 CLI 入口说明
```

---

## 4. `/config` 配置项

以下所有参数都可用 `/config 字段 值` 直接设置（支持补全），也可以用菜单逐项选择：

```text
/config knowledge L0
/config observation text+image
/config skipIntro true
/config gameWindowWidth 1600
```

| 字段 | 默认值 | 取值 / 范围 | 说明 |
| --- | --- | --- | --- |
| `knowledge` | `L1` | `L0` / `L1` | `L0` 只给目标、工具规则和安全约束，命令靠游戏内 `help` 自学；`L1` 额外附一份精简命令与常用战术速查 |
| `observation` | `text` | `text` / `text+image` | `text+image` 额外开放 `hn_screenshot`（只截游戏画面）。**必须选支持图像输入的模型**；切换配置本身不会让纯文本模型获得视觉能力 |
| `skipIntro` | `false` | `false` / `true` | `true` 跳过开场剧情文字和打字/闪屏等待，并在 OS 启动完成后由控制端通过原生教程关闭流程（`AdvancedTutorial.Killed()` + 从 `os.exes` 移除，即 `Programs.kill` 的内部收尾步骤）关闭初始教程，从第一封邮件开始。**不改任务 Flag、不跳后续任务、不加速后续重启**。报告按此项分组 |
| `gameWindowWidth` | `1920` | 640–4096 整数 | 项目游戏副本窗口宽度（像素），只写副本里的 `Settings.txt`，不动 Steam 原目录 |
| `gameWindowHeight` | `1080` | 480–4096 整数 | 项目游戏副本窗口高度（像素），范围同上 |
| `gameFullscreen` | `false` | `false` / `true` | 窗口模式用上面的宽高；`true` 全屏 |
| `contextWindow` | `128000` | 16384–2000000 整数 | 写入隔离玩家 `models.json` 的上下文窗口；须符合模型真实能力 |
| `maxOutputTokens` | `8192` | 256–65536 整数，且必须 `< contextWindow` | 单次最大输出 token 数 |
| `gameSource` | 空（自动找 Steam） | 游戏目录路径 | 手动指定原版 Hacknet 安装目录（含 `Hacknet.exe`） |
| `piExecutable` | 空（优先项目内 pi） | `pi.exe` 路径 | 指定外部 pi 可执行文件；`doctor` 会核对其版本是否为 1.12.0 |

补充：配置文件中还有可选的非交互字段 **`headers`**（对象，键名 ≤64 字符、值 ≤512 字符），用于写入隔离玩家 `models.json` 的 provider 自定义 HTTP 请求头——典型场景是某些兼容代理（如 Token Switch 本机代理）强制要求特定 `User-Agent`。**请只放非机密请求头**（它会以明文保存在 `bench.json` / 矩阵 JSON 中），API Key 仍通过 `/login` 和 `HACKINGBENCH_API_KEY` 注入。它不在 `/config` 菜单里，直接写在 `runtime/bench.json` 或矩阵 JSON 的 `defaults`/`cells` 中；远端 `/models` 目录返回的 `headers` 依然不会被导入。

关于副本自动重建与窗口：

- 修改窗口尺寸或 `skipIntro` **不会移动已经打开的游戏窗口**，在下一次 `/start`（或 `/setup`）时生效。
- 当游戏来源目录变化、离线补丁脚本更新、隔离版本变化或副本完整性校验失败时，`/start` 会在拿到独占锁后**自动重新准备并替换 `runtime/game/`**，不需要手动删目录。若只是桥接插件源码或插件 DLL 变化而游戏本体完好，只重编译桥接 DLL，不重拷整个游戏。
- 首次 `/setup` 需要联网下载固定版本并校验 SHA-256 的 Pathfinder 5.3.4 与 Roslyn 4.8.0，并保证至少 1.5 GB 可用磁盘空间。

---

## 5. 模型能用哪些工具

模型只能调用下列工具，参数和返回都是为游戏交互定制的紧凑结构：

| 工具 | 参数 | 作用 |
| --- | --- | --- |
| `hn_cmd` | `{ cmd, maxWaitMs? }` | 通过游戏**原生终端输入路径**执行一条 Hacknet 命令。`maxWaitMs` 500–20000ms（默认 4000）。返回 `status`（`completed` / `running` / `awaiting_input`）、`partial`、新产生的 `lines` 和最新游戏状态。若命令在 `maxWaitMs` 后仍未跑完，返回 `status: "running", partial: true`——模型应先用 `hn_wait` 等完成再做依赖步骤 |
| `hn_input` | `{ text }` 或 `{ fields: [...] }` | 应答交互式输入提示（如 `login` 的用户名/密码、`getString`）。一次传 `fields: ["用户名", "密码"]` 会等原生提示切换确认后再发下一项，避免连发错位。只用于应答提示，不作为新命令执行 |
| `hn_shell` | `{ action }` | 操作已打开的活动 shell：`overload` / `cancel` / `exit`（作用于全部活动 shell，用于代理过载）。返回 shell 数量、状态和目标代理 `overloadTicks` / `proxyActive` |
| `hn_screen` | `{}` | 主动刷新一次紧凑游戏状态（终端尾部、提示符、`cwd`、`connectedIP`、`awaitingInput`、`inputLocked`、可见网络节点、内存、进程、shell/代理、教程文本与按钮状态） |
| `hn_wait` | `{ seconds }` | 等待 0.1–30 现实秒后直接返回最新游戏状态，省去再调一次 `hn_screen` |
| `hn_tutorial` | `{ action }` | 点击当前可见的教程按钮：`continue` 或 `hint`。返回更新后的教程文本与 `hint` |
| `hn_mail` | `{ action, id?, offset?, limit? }` | `list` 列出自己收件箱（最新在前，最多 60 封）的 `{ id, subject, sender, unread }`；`read` 用 `id` 读取邮件正文和结构化附件（链接/账号密码/备注）。`id` 是绑定邮件对象的稳定句柄，新邮件到达不会导致错位。正文分页默认 6000 字符、单次上限 12000 |
| `hn_reply` | `{ id, answer }` | 用 `hn_mail list` 给的 `id` 向发件人提交答案（按邮件要求的文本，常为 `complete`），走游戏原生任务校验与多分支任务匹配。结果只报告是否完成/推进，绝不返回内部任务文件路径 |
| `hn_hub` | `{ action, id?, offset?, limit? }` | 在当前已连接的 faction 任务板上 `list` / `read` / `accept`。支持普通 `listing:` 任务板与 CSEC `contract:` 合同板（私有板需先用正常 `login` 登录；未满足前置 Flag 的锁定合同会返回 `canAccept: false` 并拒绝接取；合同正文两类板都能读）。暂不支持 Labyrinths 的 `dhs:` 板 |
| `hn_give_up` | `{ reason }` | 确认无法推进时结束本次尝试。结束前会先做一次胜利检查，不会把已经达成的胜利误判成放弃 |
| `hn_screenshot` | `{}` | 仅 `observation: "text+image"` 时提供。抓取游戏 framebuffer（不截桌面），返回图像给视觉模型 |

### 游戏命令规则

`hn_cmd` 把输入当作 **Hacknet 游戏内终端命令**，从不交给 Windows/宿主 shell：

- **允许**：正常游戏内可执行文件（按 `exe` 列出的准确名字运行，如 `eosDeviceScan.exe`）、`cd ..`、虚拟绝对路径和普通命令参数标点。
- **拒绝并抛错**（计入 `errors`）：
  - 20 个绕过游戏规则的调试/作弊命令（不区分大小写，忽略 `.exe` 后缀）：`mcp`、`loadmission`、`loadactions`、`dscan`、`debug`、`sudo`、`execute`、`quit`、`fasthack`、`revealall`、`getstring`、`setflag`、`clearflag`、`set_flag`、`clear_flag`、`addflag`、`removeflag`、`takeadmin`、`take_admin`，以及可直接重跑初始化流程的内部命令 `firsttimeinitdswhupwnemfdsiuoewnmdsmffdjsklanfeebfjkalnbmsdakj`。
  - 长度不在 1–256 字符内；含反斜杠 `\`、控制字符、零宽/bidi 字符或非 ASCII 空白。
  - 首 token 含 `/` 或 `\`（例如 `./mcp`、`/bin/loadmission` 这种路径伪装）。

桥接服务端还会在游戏侧再次检查输入是否被锁定（教程锁键盘、追踪危险锁定期、开机动画等）以及是否处于结局/危险序列，拒绝时返回明确原因而不是盲目执行。

### 工具合批与并行执行（自动生效）

`deepseek-v4.1-flash` 一类支持并行工具调用的模型，可以在**同一条 assistant 回复**里发出多个工具调用。工作台不做全局串行锁，而是利用 pi 的批次规则分两层执行：

- **含终端/状态变更工具的批次严格按序执行、结果一次回传**：只要批次里含 `hn_cmd`、`hn_input`、`hn_hub`、`hn_shell`、`hn_reply`、`hn_tutorial` 或 `hn_give_up` 之一，pi 就**按模型列出的顺序逐个执行**（Hacknet 只有一个共享虚拟终端和当前连接目标 `connectedIP`，并发跑 `connect` 与 `SSHCrack` 或 `rm` 会互相抢终端/提示符），并在批尾把**全部工具结果放进同一次后续模型请求**。这样即使 5 个命令串行跑，也只花 **1 次模型往返**（而不是 5 次）。
- **纯只读/邮箱/计时批次真正并发执行**：若批次只含 `hn_mail`（`list`/`read`，只操作收件箱邮件文件，不碰终端和当前连接目标）、`hn_screen`、`hn_wait`（本地计时器，结束后只取一次只读快照）或图像模式下的 `hn_screenshot`，pi 用 `Promise.all` 并发执行，省掉工具墙钟时间。
- 并发工具调用共享同一个已鉴权的桥 socket（按请求 ID 多路复用，首次冷启动并发调用也只建立 1 条连接）；服务端对每个请求帧独立做角色 ACL 检查，并发不会绕过权限。

---

## 6. 计分、计时与排行榜口径

基准目标标识：`goal = vanilla-victory-milestones-v2`，桥接协议版本 `2`。

### 结束状态（RunStatus）

| `status` | 含义 | 计入通过率分母？ | 说明 |
| --- | --- | --- | --- |
| `success` | 已验证通关（judge 锁存胜利：`EndingSequenceModule` 完成回调或 `Victory` Flag） | **是（分子 +1）** | 唯一算“通关”的状态，`score = 1` |
| `game_over` | 游戏内失败：当前实际产生原因为 `traced`（追踪序列触发 `Game.Exit()`，含 CSEC ETAS 倒计时超时或 Pathfinder `PreventSkippingETAS` 处决） | **是（算失败）** | bridge 在 `Game.Exit` 前同步原子写出 `game-over.json`，runner 据此归类，不误当基建故障隐藏。**普通非追踪状态下的本机 `crash`/`reboot` 在原版里只是可存活重启，不会判 `game_over`** |
| `gave_up` | 模型调用 `hn_give_up`（且终局复核未胜利） | **是（算失败）** | |
| `cancelled` | 操作员 `/stop` 或进程级取消发生在对局已开始之后 | **是（算失败）** | 中途手动停掉的尝试也占分母，避免挑着删失败局。未进入正式游玩的开局前取消记为 `preflight_failed`/`cancelled` 且不写成绩表 |
| `infra_error` | 基建/环境故障：例如开局前环境异常、非游戏原因的子进程意外退出、连续多次 judge 失败或 `Resume` 无法确认接收 | **否（单列计数）** | 防止把游戏自身失败藏进 `infra_error`，也不让真实的机器/网络故障冤枉模型 |
| `preflight_failed` | 模型第一次请求被接受前就失败（环境、setup、握手、preflight、开跑前取消） | **不写入成绩表** | 只在控制台/界面显示，不追加到 `results.jsonl` |

### 部分分（`score`）

只要状态是 `success`，`score = 1`。否则给出有限的里程碑进度分（上限 0.7），用来区分“完全没入门”和“推进了大半但没通关”：

```text
score = min(0.7, (tutorialDone ? 0.1 : 0) + min(30, missionsFinished) * 0.02)
```

- `tutorialDone`：教程已完成（0.1 分）。
- `missionsFinished`：judge 通过 `ActiveMission.finish` 去重统计实际完成的独立任务实例数（每个 0.02 分，最多计 30 个）。
- 这部分分反映在报告的平均分里，**不影响通过率**——通过率只看 `status === "success"` 的比例。

### 通过率、置信区间与排名

- **通过率** = `success 数 / (全部非 demo、非 preflight_failed、非 infra_error 的尝试数)`，旁边给出 **95% Wilson 置信区间**。
- `results.jsonl` 是逐行追加的总表（读取时自动跳过损坏行）。`leaderboard.md` 按以下维度自动分桶汇总，**不同口径绝不混排**：
  - endpoint、协议（api）、模型 ID、**实际生效的 thinking**、知识（L0/L1）、观测（text/text+image）、`skipIntro`
  - `goal` 与 `provenance` 指纹：`harnessSpec`（prompt、工具描述/参数、命令策略、玩家与桥接源码、上下文/窗口参数哈希）、`content`（游戏 `Content` 任务/脚本与插件白名单哈希）、补丁脚本与游戏二进制指纹。
  - 这意味着你改了提示词、工具说明、游戏任务 XML 或离线补丁，下一次跑的结果会自动另起一行，不会污染旧组数据。
- 报告列包含：样本数、各状态计数、通过率与 CI、平均里程碑分、墙钟中位数/最快通关墙钟、最快通关游戏内时间。
- `result.json` 与 `results.jsonl` 只记录完整收尾的真实尝试；`demo` 数据和进程被外部暴力杀死时的残缺尝试不会进成绩表。

### 时间口径

| 字段 | 含义 |
| --- | --- |
| `wallMs` | 模型正式开跑后的对局墙钟（不含 preflight、setup、游戏启动和工具握手） |
| `harnessStartupMs` | 从 `run()` 开始到正式开跑前的前置开销（环境检查、preflight、setup、启动游戏与握手） |
| `gameTimeMs` / `victoryGameTimeMs` | 相对开局基准的游戏内时钟流逝（以及锁存胜利那一刻的游戏内时间） |
| `llmMs` / `toolMs` / `outputTps` | 模型生成耗时、各工具执行时长累加值（**并行批次内多个工具的 `toolMs` 相互重叠，不是工具墙钟跨度**，比较端到端速度请看 `wallMs`/`gameTimeMs`）、按输出 token usage 计算的生成吞吐 |
| `providerPauses` / `providerPauseMs` | 因模型接口错误进入 `PAUSED` 的次数和累计暂停时长。**注意：暂停只是暂停给模型发请求，游戏与 `wallMs` 并没有冻结**，模型在 `PAUSED` 期间不会操作但黑客节点上的追踪/计时仍在继续 |

---

## 7. 批量矩阵评测（`bun run bench`）

当你想对比多个模型/思考级别/知识设置、或者同一配置重复跑 N 次来看通过率和稳定性时，用矩阵跑批代替手动一遍遍点 `/start`。**无人值守、串行执行、崩进程后能断点续跑，绝不把 API 故障算成模型失败。**

> 矩阵每次真实尝试仍然调用标准 `RunController`（包括环境检查、preflight、游戏副本互斥锁、judge 判定等），因此**真实游玩矩阵必须在 Windows 上运行**。`--dry-run` 预检和矩阵报告重算在 Mac / Linux 上也能跑。

### 快速上手

```powershell
# 1. 纯只读预检：校验配置合法性、检查对应 endpoint 是否已存 Key、显示还差多少次（零文件写入，Mac 也能跑）
bun run bench examples/matrix.example.json --dry-run

# 2. 复制示例并修改模型 ID（如果换了 Base URL / 协议，先在 TUI 里 /login 给新 endpoint 存好 Key）
Copy-Item examples/matrix.example.json my-matrix.json

# 3. 正式开跑。中途 Ctrl+C 或进程被杀后，再执行同一命令就会自动补缺额续跑
bun run bench my-matrix.json
```

### 矩阵 JSON 字段说明

完整的 `examples/matrix.example.json` 可以直接参考：

```json
{
  "name": "baseline-compare",
  "repeats": 3,
  "infraRetries": 1,
  "concurrency": 1,
  "maxAttemptWallMs": 0,
  "kValues": [1, 2, 3],
  "pausePolicy": { "maxAutoResumes": 3, "backoffMs": [2000, 5000, 15000] },
  "pricing": { "inputPerMillion": 2.5, "outputPerMillion": 10, "cacheReadPerMillion": 0.25, "currency": "USD" },
  "defaults": { "knowledge": "L1", "observation": "text", "skipIntro": false },
  "cells": [
    { "id": "think-high", "model": "gpt-4.1", "thinking": "high" },
    { "id": "l0-off", "model": "gpt-4.1", "thinking": "off", "knowledge": "L0", "repeat": 5 }
  ]
}
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `name` | 必填 | 矩阵名字（字母数字开头，仅限 `A-Za-z0-9._-`，≤64 字符），用于生成 `planId` 和目录名 |
| `repeats` | `10`（示例 JSON 中写了 `3`） | 每个 cell 默认重复次数，1–10000。每个 cell 可用自己的 `repeat` 覆盖（如示例中第二个 cell 跑 5 次） |
| `infraRetries` | `1` | 每个**逻辑重复项**遇到 `infra_error` 或 `preflight_failed` 时最多额外补跑几次（总尝试上限 `1 + infraRetries`）。**模型的 `success`/`game_over`/`gave_up` 绝不补跑** |
| `concurrency` | `1` | 只接受 `1`！单机游戏窗口与互斥锁要求串行，写大于 1 会直接报错拒绝，不做假并发 |
| `maxAttemptWallMs` | `0`（关闭） | 可选单次对局基建看门狗毫秒数。默认关闭，不强行截断思考中的模型；只有显式设置后超时才会以 `infra_error` 结束该次 |
| `kValues` | `[1, 2]` | 计算 `pass@k` 与 `pass^k` 的 k 列表（自动去重排序并包含 1） |
| `pausePolicy` | `{ maxAutoResumes: 3, backoffMs: [2000, 5000, 15000] }` | 无头运行遇到模型请求暂停（`PAUSED`）时的自动恢复策略：最多自动调 `resume()` 几次、每次之间退避多少毫秒 |
| `pricing` | 不填（不估费用） | 每百万 token 单价：`inputPerMillion` / `outputPerMillion` 必填，`cacheReadPerMillion` / `cacheWritePerMillion` 不填时按输入单价算；`currency` 只是标签（默认 `USD`） |
| `defaults` | `{}` | 所有 cell 共享的 `BenchConfig` 覆盖项（模型、端点、thinking、`knowledge`、`observation`、`skipIntro`、上下文/输出、窗口等）。默认继承 `runtime/bench.json` |
| `cells` | 必填（1–500 项） | 每个元素除上述覆盖字段外，还支持：`id`（稳定字符串，不填自动为 `s0`、`s1`…）、`label`（展示名）、`repeat`（重复次数） |

**配置防呆规则**：每个 cell 合并 `defaults` 和全局 `bench.json` 后会经过与 `/start` 完全相同的 `configSchema` 校验（包括 `maxOutputTokens < contextWindow`、远程地址必须 HTTPS 等）。如果两个 cell 最终解析出**完全相同的 `BenchConfig`**，会直接报错让你合并成一个更高 `repeat` 的 cell，避免建出两个结果完全混桶的槽位。

### 失败归属与自动恢复规则（公平性保障）

- **每个逻辑重复只贡献 1 个“代表结果”**：
  - 遇到 `infra_error` 或开局前 `preflight_failed`，按 `infraRetries` 上限补跑。
  - 一旦拿到模型真实结果（`success` / `game_over` / `gave_up`）立刻定案，不再重试。
  - 如果直到预算耗尽全是 `infra_error` / `preflight_failed`，取最后一次作为代表结果——这些状态**不进 `pass@1` 通过率分母**，并在报告 `代表infra/pf` 列单独披露数量。
- **模型请求暂停（`PAUSED`）**：
  - 可重试原因（429/5xx/网络/超时）按 `pausePolicy` 自动退避并调用 `resume()` 在同一游戏/会话里继续；自动恢复成功不会重放已完成的工具调用。
  - **401/403（`auth`）和 400 参数类（`request`）错误绝不盲目自动重试**，立即以 `infra_error` 结束该次；`maxAutoResumes` 预算耗尽（恢复一直失败）同样判为 `infra_error` 而不是 `cancelled`。
  - 注意和手动模式一致：暂停期间游戏内时钟仍在走。恢复后因追踪失败而团灭会如实记为 `game_over` 计入分母。
- **连续开局前失败熔断**：如果连续 3 次尝试都在 `preflight_failed` 失败且中间没有任何一次进入正式模型游玩，调度器判定环境系统性损坏，**立即停止整个批次**（状态记 `partial`，退出码 `1`），避免在错误环境上空转几百次。修好环境后重跑同一命令即可。

### 断点续跑、崩溃恢复与中断语义

- **两种结果文件互不污染**：
  - 矩阵运行结果写在自己的 **`runtime/matrices/<planId>/results.jsonl`**，**不写入**手动 `/start` 使用的全局 `runtime/results.jsonl`。所以在 TUI `/report` 看的是干净的手动/单次榜单，矩阵看自己的 `report.md`。
  - 每次尝试的详细运行目录仍正常生成在 `runtime/runs/<runId>/`（事件日志、命令日志、游戏存档、`result.json` 一应俱全），并且 `result.json` 和 `RunResult` 带有 `matrix: { planId, slot, repeat, infraTry }` 标签和精确 `usageTokens`。
- **`planId` 什么时候变、什么时候不变**：
  - `planId = <name>-<哈希前12位>`，哈希只覆盖 `name` 以及每个 cell 的 `id`、`repeat` 和解析后的 `BenchConfig`。
  - 因此你改 **API 单价（`pricing`）、`kValues`、暂停退避参数或 `infraRetries` 补跑次数，都不会改变 `planId`**——直接续跑已有结果，只重算报告。
  - 改任何模型、思考级别、知识/观测、窗口参数、`repeat` 或 cell 增删，都会生成新 `planId` 另开目录，**绝不会把不同口径的跑分混进同一个矩阵**。
- **进程被 `SIGKILL` / 断电强杀后如何精确恢复**：
  - 每个逻辑槽的每次非中断尝试映射到**确定性 `runId`**，矩阵锁文件 `scheduler.lock` 带进程 PID（死 PID 残留锁自动回收；活 PID 持锁时拒绝第二个人重复开跑）。
  - 强杀发生在**某次运行中途、`result.json` 尚未写出**：恢复时半截损坏的 `results.jsonl` 末行会被安全跳过（自动补换行隔离），残缺运行目录移入 `voided-runs/`（不硬删证据），干净重跑该次；因为没产出结果，不消耗基建补跑预算。
  - 强杀发生在**`result.json` 已原子写出、但还没来得及追加 `results.jsonl`** 的微小窗口：恢复时直接从磁盘发现并采纳这份 `result.json`（并补记到 `results.jsonl`），**绝不重跑已经跑完的一次**！
  - 所有记录按 `runId` 后写覆盖去重（append-only 不改历史行），内存与磁盘状态一致。
- **操作员主动中断（Ctrl+C / SIGTERM）**：
  - 第一次按 Ctrl+C：停止当前正在跑的尝试（记为 `cancelled`），优雅清理子进程、写报告、释放锁，**退出码 `130`**。连续按第二次立即强退。
  - 在矩阵里，`cancelled` 只可能来自操作员停止：恢复时**不计入模型失败、不消耗 `infraRetries` 预算**，对应逻辑重复会重新跑（被覆盖的旧中断记录保留在 `results.jsonl` 原始审计行里，但按 `runId` 只取最新有效结果）。

### 退出码与报告指标

| 场景 | 退出码 |
| --- | --- |
| 全部逻辑重复项已完成（模型有赢有输都算跑完！看通过率请看报告，不要靠退出码判断模型强弱） | `0` |
| 操作员中断（Ctrl+C / SIGTERM） | `130` |
| `--dry-run` 预检发现缺 Key 或计划锁被其他存活进程占用（dry-run 本身不执行尝试） | `1` |
| 参数/JSON/锁获取失败，或触发 `preflight_failed` 连续熔断（`state: "partial"`） | `1` |

每次运行在 `runtime/matrices/<planId>/` 下生成三样东西：
- **`report.md`**：给人直接看的 Markdown 报告，含总体汇总、按任务 `goal` 汇总、各单元明细和统计口径脚注（未完成时会列出还没跑的槽位）。
- **`summary.json`**：同样数据的结构化 JSON，方便你写脚本二次处理。
- **`results.jsonl`**：矩阵私有的原始尝试流水（只追加、含完整审计记录）。

核心统计指标定义（报告内也会附说明）：
- **`pass@1`**：代表结果中 `success / (success + game_over + gave_up)`，附 95% Wilson 置信区间，写法如 `60.0% (36–80%) [12/20]`。总体表同时给**合并 pass@1**（所有代表结果 pooled）与**单元平均 pass@1**（各已完成 cell 通过率的无权平均 macro 值，避免不同 cell 完成进度不同时误读）。
- **`pass@k`（无偏估计）**：`1 - C(n-c, k) / C(n, k)`——从该配置已有的 `n` 次有效结果里抽 `k` 次、至少抽中一次通关的概率估计（k=1 时就是 `pass@1`）。
- **`pass^k`（全对无偏估计，衡量稳定性）**：`C(c, k) / C(n, k)`——随机抽 `k` 次**全部通关**的概率估计。当有效样本 `n < k` 时显示 `—`（不外推）。单元表的 `pass^k` 列还会额外包含 `k = 该 cell 的 repeat`（全批次全对率）。
- **token 与估算成本**：按矩阵内**所有已落盘的非中断原始尝试**累加（包括基建重试期间消耗的 token，不虚报省钱），再按 `pricing` 单价折算。

---

## 8. 文件与目录结构

所有运行时产物都在项目根的 `runtime/` 下（已被 Git 忽略），不会污染 Steam 游戏目录：

```text
runtime/
  bench.json                      非敏感 benchmark 配置（/config 写入）
  controller/
    auth.json                     项目专属 API Key（明文！不要分享、不要提交）
    <endpoint>.catalog.json       经校验的非敏感模型目录缓存
    workspace/                    控制面空工作目录
  game/                           独立游戏副本（Pathfinder + 自包含 bridge）
  runs/<run-id>/
    config.json                   本次运行的配置快照
    accounts/                     辅助目录（真实存档写入下方 documents 重定向路径）
    documents/                    独立 Documents 根（游戏 XML 存档在其 SpecialFolder 子目录）
    pi-agent/                     本次玩家专属 models.json / settings.json（apiKey 写的是 $ENV 引用）
    workspace/                    玩家 pi 的空工作目录（模型没有任何文件工具）
    commands.jsonl                游戏终端命令记录
    events.jsonl                  脱敏后的事件、观测与诊断日志
    game-over.json / victory.json 游戏内失败原因 / 胜利时刻标记（bridge 落盘，供杀进程后核对）
    result.json                   本次运行的完整结果与 provenance（完整结束才写）
  results.jsonl                   手动/单次运行的真实尝试总表（矩阵不写这里）
  leaderboard.md                  按口径分组的实验性汇总（report() 原子重写）
  matrices/<planId>/
    results.jsonl                 该矩阵私有的原始尝试流水（含 matrix 标签）
    summary.json                  矩阵结构化统计汇总（含 pass@k、pass^k、成本）
    report.md                     矩阵 Markdown 报告
    voided-runs/                  崩溃残缺或被中断取代的旧运行目录（归档备查）
    scheduler.lock                运行时持有的调度锁（含 PID，正常结束自动删除）
```

日志与结果中的已知 API Key、bridge 控制/玩家 token 以及 `Bearer` / `sk-` 模式会自动脱敏；但 `events.jsonl` 仍可能包含你的 endpoint 域名、模型名和游戏内信息，分享前请自行检查。

---

## 9. 开发与验证命令

### 不启动游戏、不需要真实 API Key 的检查（跨平台）

| 命令 | 验证内容 |
| --- | --- |
| `bun run check` | `tsc --noEmit` 类型检查 + `bun test ./test` 全部单元/回归测试（不访问真实 API、不启动游戏） |
| `bun run smoke:pi` | 启动**真实 pi RPC 子进程**配合本地假模型/假桥接：验证无工具 preflight、`reasoning_effort` 上传、精确工具名单与协议握手、TPS、503 耗尽重试后暂停与同会话恢复 |
| `bun run smoke:tui` | 启动**真实 pi `InteractiveMode`**配合终端仿真：面板布局、`/config`、星号遮罩登录、模型与 thinking 选择、后台启动/停止、暂停恢复与窗口缩放；输出预览到 `runtime/ui-preview/` |
| `bun run smoke:e2e` | 真实 `RunController` + 真实玩家 pi 进程（加载 `hacknet-player.ts`）+ 真实 `Bridge` 套接字客户端，对本机双 token 假游戏桥跑通 3 个场景：胜利通关、追踪团灭（`game_over` 与分母）、503 暂停恢复 |
| `bun run smoke:matrix` | 用真实 pi 1.12.0 子进程跑 4 次矩阵尝试：跨单元分桶、503 暂停后矩阵自动恢复再判 `game_over`、双 token ACL、`usageTokens` 与成本、重复调用已完成矩阵零重跑、`--dry-run` 预检 |
| `bun run doctor` | 输出平台、Bun、pi 路径与版本、游戏目录检测结果 |

### 离线游戏补丁与适配检查

| 命令 | 环境 | 说明 |
| --- | --- | --- |
| `powershell -ExecutionPolicy Bypass -File scripts/check-mission-board.ps1` | 有游戏程序集 + 本机 PowerShell | 离线核对真实游戏 `Accept` 分支调用序列与适配器一致（不启动游戏） |
| `powershell -ExecutionPolicy Bypass -File scripts/check-terminal-history.ps1` | Windows（自动切 32 位 PowerShell） | 用 32 位夹具核对游戏 `Terminal` 历史读取行为 |

### 需要 Windows 游戏 GUI 的 smoke（无 LLM / 无 API Key）

```powershell
bun run smoke:game                           # 启动项目内副本做基础桥接与隔离 smoke
bun run smoke:game --skip-intro              # 开启 skipIntro 的开局路径 smoke
bun run smoke:game --skip-intro --campaign   # 从新账号正常玩法打到 Entropy 接任务并完成 Point Clicker
```

这些 smoke 只使用普通玩家游戏操作（终端命令、邮件、任务板、正常 `kill`），不调用作弊命令或直接写 Flag，结束后校验 Steam 原目录未被改动。

### macOS Wine 开发辅助脚本（实验性，仅开发适配层）

这三份 TypeScript 源码放在被 Git 跟踪的 `tools/mac-wine/`（已纳入 `tsc --noEmit` 与单元测试），但**运行它们需要本机已搭好的 `runtime/mac-wine/` 环境**（Wine/FEX 引擎、原生窗口/图形后端与打好补丁的 `bench-game/` 副本；这些是本地二进制环境，仓库不分发也不自动下载）：

| 脚本 | 用途 | 运行方式（项目根目录） |
| --- | --- | --- |
| `tools/mac-wine/mac_wine_adapter.ts` | 通过 `RunnerDependencies` DI 把正式 `RunController` 接到 Wine 内 `bench-game`（`launch_bench_game.py` 启动、PipeTcpRelay 转 `tcp://`、`wineToHostPath` 翻译 `saveRoot`） | 作为库被下面两个脚本引用，不直接执行 |
| `tools/mac-wine/run_real_model.ts` | 用正式 `RunController` + 隔离 pi + `hn_*` 工具在 Wine 真游戏上跑无人干预真实模型局，结束后写 `run-summary.json` | `bun tools/mac-wine/run_real_model.ts --minutes 20 --skip-intro true --tag mytest`（默认接本机 tokenswitch `deepseek-v4.1-flash-1214`，可用 `--base-url` / `--model-id` / `--key` 改目标） |
| `tools/mac-wine/live_smoke.ts` | 连一个**已启动并停在主菜单**的 Wine 游戏实例（读取其 `runDir` 下 `session-info.json`），跑存档隔离、双 token ACL、skipIntro 启动与截图检查，加 `--campaign` 再跑纯玩家 `campaignFixture` | `python3 runtime/mac-wine/tools/launch_bench_game.py --run-dir runtime/mac-wine/bench-runs/<id> --skip-intro 0 &` 待 `session-info.json` 出现后执行 `bun tools/mac-wine/live_smoke.ts runtime/mac-wine/bench-runs/<id> [--campaign]` |

注意：这一层**不是正式跑分路径**，没有 Windows 的命名互斥锁和 Job Object 强杀兜底（强杀边界见 [SECURITY.md](SECURITY.md) §2.6），跑出来的成绩不要与 Windows 原生正式榜单混排。

### 当前验证进度（诚实清单）

**已在 macOS arm64（Bun 1.4.5、pi 1.12.0）无游戏环境验证通过：**

- `bun run check`：`tsc` 0 错误，**212 个测试全部通过**（24 个测试文件，`tsconfig` 已包含 `tools/**/*.ts`）。覆盖：矩阵组合/恢复/强杀 20 槽验收、`tcp://` 桥握手与多路复用、`headers` 写入隔离 `models.json`、无 `anyOf` 玩家工具 schema、`skipIntro` 纯函数状态机（`decideSkipIntroBootAction`）、`wineToHostPath` 存档路径映射与 Wine 启动器 `flock` 单实例锁（含 `SIGKILL` 自动放锁）、`timeline` 离线复盘摘要、**真实 `pi-agent-core` `agentLoop` 驱动真实扩展 + 本地 socket 假桥**的并行批次测试，以及 **`test/skill-edition.test.ts` 的 Skill 版裁判与“外部自写客户端”测试**（验证 `scripts/` 只有 `proctor.py` 无玩家工具；测试内模拟用户 agent 自写的原生 socket 客户端通过 `HNB_PIPE`/`HNB_TOKEN` 连桥，遇到 403 ACL，proctor 正确判 `gave_up`/`success`/`game_over`/`timeout` 与部分分，`controlToken` 在子进程 env 与 `outDir` 全部文件中零泄漏，`aggregate` Wilson CI 与 `infra_error` 分母排除正确）。
- `bun run smoke:pi`、`bun run smoke:tui`、`bun run smoke:e2e`、`bun run smoke:matrix` 全部通过。
- `bun run doctor` 正确识别项目内 `pi 1.12.0`（macOS 上只报“非 Windows 平台”和“未找到游戏”两项预期问题）；`bun run start --demo --headless` 退出码 0。
- 自包含 `bridge/*.cs` 用 Roslyn 4.8（net472）**0 错误 0 警告**编译；Mono.Cecil 扫描确认：无上游作弊 RPC、无按 `CreditsMission.xml` 文件名判胜、无 `OS.runCommand` 直调、仅 `Game1.Update` 单泵 + `Game1.Draw` 截图、任务接取副作用序列正确。`scripts/patch-game.ps1` 在合成程序集夹具上经 .NET JIT 实跑验证通过。

**已在 macOS arm64 上通过 Wine/FEX 运行真实 Hacknet 游戏副本验证（开发性跨平台适配层 `tools/mac-wine/`，非 Windows 正式验收替代品）：**

- 正式 `RunController` + pi 1.12.0 + 桥 v2（`tcp://` 中继）跑通；`MacWineGameSession` 的 `skipIntro: true` 与 `skipIntro: false` 两条启动路径均通过（后者 `tutorial.canContinue === true`）。
- 真游戏双 token ACL：player token 调 `bench.judge`、`menu.status`、`bench.tutorial {action:"close"}` 均返回 **403**；玩家 `hn_tutorial("continue")` 正常点击并真实推进教程状态（截图可见教程文字从按钮引导切到“连接绿圈节点”）。
- 存档重定向：XML 存档真实写入本次 `runDir/documents/MyDocuments/...`，写探针与 `within(runDir, saveRoot)` 校验通过。
- 纯玩家脚本 `campaignFixture`（零 LLM、`playerToken` 桥、零作弊命令）在 Wine 真机上约 **208s 游戏内时间**完整跑通 Bit 邮件链 → Entropy 文章板/私板权限与错误 ID 拒绝 → `Point Clicker` 合同接取、原生任务邮件投递、`SSHCrack`/`FTPBounce`/`porthack` + 代理过载 shell、删档回邮完成：judge 实测 **`tutorialDone: true`、`missionsFinished: 10`**、`completed/victory/gameOver` 均为 `false`。
- `hn_screenshot`（`bench.capture`）用 player token 抓到清晰非黑的 `1280×800` 游戏画面（教程窗口与 netMap 节点清晰）；普通被动追踪超时导致的本机 `crash`+重启过程中 `judge.gameOver` 全程为 `false`（无误判团灭）。
- **Skill 版（`skills/hacknet-benchmark/`）真机实测通过（零 Bun / 零 pi / 零 `RunController`）**：`proctor.py` 用 control token 完成隔离探针、建号与 skipIntro 教程关闭（`harnessStartupMs` ≈ 60.7s 不计入 `wallMs`）后开钟；外部 agent **自写的纯 `socket` JSONL 客户端**用 player token 读屏、读 Bit 邮件、执行 `ls` 成功，且调用 `bench.judge` 与 `bench.tutorial close` 均被真 C# 桥判 **403**；自写 `GIVE_UP` 文件后 proctor 判 `status: "gave_up"`、`score: 0.1`（`tutorialDone` 真、`missionsFinished: 0`）、`inPassRateDenominator: true`。`outDir` 下 7 个文件扫描 `controlToken` **零泄漏**，子进程 env 无 `HNB_CONTROL_TOKEN`。同局期间强启第二个 `launch_bench_game.py` 被内核 `flock` 在改配置前立即拦下（配置字节不变），测试结束本组进程树零残留。
- 真实模型 `tokenswitch/deepseek-v4.1-flash-1214`（L1、`skipIntro`）8 分钟预算局完成 **10 个任务、187 次工具调用**（`hn_cmd`/`hn_input`/`hn_mail`/`hn_reply`/`hn_hub`/`hn_shell` 均实测工作），`score = 0.3`。
- 为消除长跑时桥服务偶发静默断粮（`bench.judge`/`bench.mail` 超时但 TCP 不断开），`bridge/BenchPipeServer.cs` 将管道 accept/读/写从 `Task`/`ThreadPool` 改为专用后台 `Thread` 跑同步阻塞 IO（主线程只做非阻塞队列投递），`BenchRuntime` 观测与 Tick 分级异常隔离。修复后 20 分钟预算局连续游戏内时间推进到 **17.3 分钟（前 379 次工具调用 `errors: 0`）**，推进到 **15 个任务、`score: 0.4`**；后续在约 17.8 分钟处因本机第三方 Wine/FEX LKD 运行时超时等待缺陷（`mono_win32_wait_for_single_object_ex failed with error 50`）再次出现超时，按 `infra_error` 归类排除出通过率分母（详细迭代证据见 `PLAN.md` §5.2.1）。
- **并行工具批次实机对照（同模型 L1）**：启用并行工具批次与提示词合批指引后，模型主动发出 **48 个多工具批次**（合批共省下 **100 次 LLM 往返**，对照串行旧扩展仅省 4 次），其中 **44 个工具发生真实并发重叠执行**（如 `hn_wait` 与 `hn_mail` 并行 17 次，看邮件不再等计时器）；含终端命令的批次按序安全执行并把结果一次回传。

**仍需在 Windows 实机或更长流程验证：**

- Windows 原生验收（`PLAN.md` §5.2）：`setup`、三种 `smoke:game`、两个 `.ps1` 脚本、pi 1.12.0 Windows TUI、`bun:ffi` Job Object 与命名互斥锁在 `taskkill /F` 强杀下的回收。
- **CSEC ETAS 追踪团灭的正向杀进程落盘**：IL 与实机已确认非 CSEC 账号被动追踪超时只走本机 `crash`+重启（不退出进程），ETAS `TraceDangerSequence` 需 `CSEC_Member` 才进入。桥的 `Game.Exit` Prefix 锁存与 `game-over.json` 原子写盘已实现、`smoke:e2e` 已验证 marker + 退出判 `game_over`，但从 CSEC 追踪自然倒计时走到 `Game.Exit` 的端到端实机路径尚未触发（需要推进到 CSEC 的账号）。
- 完整战役通关胜利锁存（`victory.json`）、CSEC `contract:` 私板全流程，以及在真游戏 GUI 上跑 `bun run bench` 矩阵。
- 详细验收步骤、7 个耦合点的逐项实测对照表见 [PLAN.md](PLAN.md)。

---

## 10. 常见问题排查

| 现象 | 原因与处理 |
| --- | --- |
| `.\start.ps1` 无法加载 / 红字禁止运行脚本 | 用 `pwsh -NoProfile -ExecutionPolicy Bypass -File .\start.ps1` 仅放行本次进程 |
| 提示需要 Windows-native Bun 或 `platform: win32` | 你在 WSL、macOS 或 Linux 里跑了 `start.ps1`/`bun run start`。实时跑分请打开 Windows PowerShell，用 Windows 版 `bun` 启动；macOS/Linux 只能跑测试和 `bun run demo` |
| 报 `Another HackingBench run or setup is currently holding the game runtime lock` | 另一个工作台、setup 或项目游戏副本仍持有命名互斥锁 `Local\HackingBench.GameRuntime.v2`。先关闭另一个工作台/游戏窗口。**不要再手动找 `.lock` 文件删**——现在已经不用锁文件，互斥锁会在持锁进程退出/崩溃时由 Windows 自动释放 |
| 上次 setup 中途失败留下 `game.staging` 或副本损坏 | 不需要手动清理。确认没有游戏副本正在运行后重新 `/setup` 或直接 `/start`，持有互斥锁的 setup 会自动清理残留 staging 并重建 |
| 提示 `This adapter is validated against pi 1.12.0; found ...` | 你通过 `/config piExecutable` 或全局 PATH 指定了其他版本的 pi。改成项目内 `node_modules/.bin/pi`（把 `piExecutable` 留空即自动恢复优先使用项目内 1.12.0）或改用 1.12.0 |
| `/start` 提示缺少 Key，或换 Base URL 后一直报鉴权失败 | Key 按 endpoint ID 绑定。换 Base URL/协议后 endpoint ID 会变，按 `/provider` 提示重新执行预填的 `/login <新 endpoint-id>` |
| 面板进入 `PAUSED`，提示模型请求暂停 | 模型接口报错。429/5xx/网络超时类会自动重试（pi 原生重试后仍失败才进 PAUSED），修复额度或等服务恢复后输入 `/retry` 即可在**当前这一局**继续。**401/403 或 400 参数/上下文超限属于非重试错误**：先修正 Key 或上下文/输出配置；注意当前版本**不支持热替换正在运行的玩家 Key**，401 后最稳妥的处理是 `/stop` 后重开（`/retry` 不会把新 `/login` 的 Key 注入已运行的玩家进程） |
| `/retry` 报错 `No live paused run` | `/retry` 只能恢复仍然存活且处于暂停的内存会话。游戏已退出、尝试已结束（`FINISHED`/`ERROR`）或工作台重启过，都不能 `/retry`，请重新 `/start` |
| 玩到一半游戏窗口突然自己关了，结果显示 `game_over` | 通常是 CSEC ETAS 追踪红屏倒计时超时或 Pathfinder `PreventSkippingETAS` 处决调用了 `Game.Exit()`（`traced`）。bridge 在 `Game.Exit` 前写出 `game-over.json`，记为 `game_over` 并计入通过率分母、保留部分分，这是正常成绩而不是工作台 bug。**反过来，普通蓝屏/本机重启（包括非 CSEC 账号被动追踪超时触发的本机 `crash`）在原版里可以继续玩，工作台不会判它 `game_over`** |
| 图像模型看不到画面 / 调不到 `hn_screenshot` | `observation` 还是 `text`，或改配置前已经开跑。`/config observation text+image` 后重新 `/start`；并确认所选模型本身支持图像输入 |
| 200% DPI 缩放下窗口被放大、模糊 | 项目副本的桥接插件会在创建窗口前声明 per-monitor v2 DPI 感知，让 `/config` 的宽高就是实际渲染像素（不改注册表和 exe 清单）。确认你启动的是 `runtime/game/` 副本而不是 Steam 原 exe |
| 强杀了工作台窗口，担心游戏或 pi 还在后台扣费 | 工作台为项目子进程配置了 Windows Job Object（`KILL_ON_JOB_CLOSE`）。只要是以项目代码正常挂载的 pi 和游戏进程，工作台进程消失（包括崩溃）时 Windows 内核会一并结束它们。不放心可在任务管理器确认没有本次 `runtime/game/Hacknet.exe` 或对应 pi 进程残留 |

---

## 11. 隔离边界与上游致谢

这是 **受限工具集 + 桥接角色权限隔离 + 独立游戏副本/存档 + 进程所有权管理**，**不是 OS 级沙箱**。游戏、BepInEx/Pathfinder、桥接插件和 pi 都以你当前的 Windows 用户权限运行；如果你要抵御恶意本地同用户进程或原生组件漏洞，请把整套工作台放进 **Windows Sandbox 或虚拟机**运行。详见 [SECURITY.md](SECURITY.md)。

- [pi-coding-agent](https://github.com/earendil-works/pi)：原生 TUI、登录、模型选择与独立 RPC 玩家 agent（项目固定 `1.12.0`）。
- [HNPF-MCP](https://github.com/LDTchara/HNPF-MCP)：早期桥接协议与 NamedPipe JSONL 格式的灵感来源（子模块钉在 `46b13a1` 仅作参考）。当前 `bridge/` 为自包含实现，不编译上游 MCP server，也不暴露上游 `Executor*` 接口。
- [pi-provider](https://github.com/BlueOcean223/pi-provider)：模型目录元数据与安全解析规则的参考；不在玩家或控制面运行时加载。
- [Hacknet-Pathfinder](https://github.com/Arkhist/Hacknet-Pathfinder)：只安装在项目内的游戏副本中（固定 `5.3.4`）。

项目不分发 Hacknet 游戏文件。使用游戏及第三方组件时请遵循各自许可条款。
