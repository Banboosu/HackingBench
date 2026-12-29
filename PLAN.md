# HackingBench 设计与路线图

本文描述 HackingBench **当前有效的设计原理、关键取舍、基准效度与后续路线**。

> 当前技术基线：**pi 1.12.0**（`pi-ai` / `pi-coding-agent` / `pi-tui` 均固定 1.12.0）、自包含 **C# 游戏内桥接协议 v2**、**离线补丁 v3**、基准目标 **`vanilla-victory-milestones-v2`**。
> 本文替代了早期按日期逐段追加的实施流水账（v0.1/v0.2 历史记录可在 Git 提交 `2cdcdd3` 及更早版本的 `PLAN.md` 中查看）。日常操作说明见 [README.md](README.md)，安全边界见 [SECURITY.md](SECURITY.md)。

---

## 1. 目标与非目标

### 要测量什么

在给定模型接口、提示知识水平（L0/L1）、观测方式（纯文本/文本+截图）和运行参数下，测量模型在 Hacknet 原版战役中的**真实通关率、速度（墙钟与游戏内时间）、工具调用效率与里程碑推进能力**，并保证结果可归因、可复现口径、不受模型作弊或测试工具 bug 污染。

### 明确不做的事（Non-goals）

| 非目标 | 原因与当前立场 |
| --- | --- |
| **不是操作系统沙箱** | 游戏、BepInEx/Pathfinder、bridge 和 pi 都以当前 Windows 用户权限运行。我们提供的是“模型工具限制 + 桥接角色权限”，强隔离交给 Windows Sandbox / VM（见 SECURITY.md） |
| **当前结果不等于“防背题”泛化渗透能力** | 原版战役是固定公开剧情，模型预训练可能记住攻略与部分固定凭据。当前 goal 衡量的是**原版战役速通表现**；防背题任务集是路线图 M4 的核心工作（见第 4 节） |
| **不设硬性 token / 步数 / 时间预算强停** | 速度是速通成绩的一部分，绕路会自然体现在墙钟与步数上，由模型自己决定何时 `hn_give_up`。只保留安全与基建层面的超时保护 |
| **不支持 OAuth 订阅账号跑分** | 玩家 pi 通过 `/provider` 的 Base URL + API Key（`models.json` 的 `$ENV` 注入）调用模型；pi 原生 ChatGPT/Codex 等 OAuth 订阅登录未接入受限 runner |
| **不支持运行中热替换玩家 API Key** | 玩家 Key 在启动时注入子进程环境。401/403 后 `/retry` 沿用原进程环境，重开（`/stop` → `/start`）才会用新 Key |
| **暂不支持 Labyrinths DLC 任务板与全流程评分** | 保留 DLC 文件不删，但 `hn_hub` 对 `dhs:` 板显式拒绝，goal 只针对原版战役 |
| **暂不支持工作台重启后的断点续跑** | 玩家 pi 以 `--no-session` 启动，会话只在内存中。`/retry` 仅恢复**进程仍存活**的暂停对局；工作台重启后需新开一局（见 M5） |

---

## 2. 系统架构

### 2.1 整体数据流

```mermaid
flowchart LR
    Op["操作员<br/>原生 pi TUI 控制面"] --> RC["RunController<br/>单次运行状态机"]
    RC -->|controlToken / 控制 ACL<br/>bench.judge · menu.*| Pipe{"NamedPipe<br/>协议 v2<br/>DACL 限当前用户"}
    Pipe --> B["自包含 C# Bridge<br/>Game1.Update 单主线程泵<br/>BridgeAcl + 时效/取消检查"]
    B --> G["Hacknet 游戏副本<br/>Pathfinder 5.3.4 + 离线补丁 v3<br/>独立 documents 存档"]

    RC -->|spawn + 独立 pi-agent 配置<br/>HACKINGBENCH_API_KEY| P["玩家 pi 1.12.0<br/>--mode rpc 子进程"]
    LLM["模型 API 端点"] <-->|OpenAI / Anthropic 协议| P
    P --> Ext["hacknet-player.ts 扩展<br/>仅 10(+1) 个 hn_* 工具"]
    Ext -->|playerToken / 仅 10 个 bench.*| Pipe

    G --> J["JudgeTracker<br/>Harmony 钩子锁存胜利/失败<br/>去重任务完成计数"]
    J -->|进程退出前原子写盘| F["game-over.json / victory.json"]
    F --> RC
```

### 2.2 各层职责

| 层 | 主要代码位置 | 职责 |
| --- | --- | --- |
| 操作员控制面 | `src/ui/`（`native.ts`、`controller.ts`、`layout.ts`、`feedback.ts`、`secret.ts`） | 原生 pi `InteractiveMode` 面板与命令；配置持久化；`/login` 星号遮罩适配；自身**禁止任何模型请求与宿主工具** |
| 运行编排器与矩阵 | `src/runner.ts`、`src/core/benchmark.ts`、`src/core/recovery.ts`、`src/report.ts`、`src/core/matrix.ts`、`src/core/matrix-runner.ts` | 单次运行生命周期、双 token 会话协调、单飞 judge 裁决、Provider 错误恢复、部分分/通过率统计与报告分组；批量矩阵计划校验、PID 计划锁、崩溃恢复归约与 pass@k/pass^k 报告 |
| 隔离与所有权 | `src/core/ownership.ts`、`src/pi/jail.ts`、`src/pi/rpc.ts`、`src/pi/project.ts` | Windows 命名互斥锁与 Job Object、玩家模型规格快照与 jail 参数、JSONL RPC 客户端（EPIPE/监听器隔离）、项目专属 `auth.json` |
| 游戏会话与准备 | `src/game/session.ts`、`src/game/setup.ts`、`src/game/integrity.ts`、`scripts/patch-game.ps1` | 准备/自愈重建游戏副本、二进制与插件/内容指纹校验、编译自包含 bridge（临时文件原子替换）、存档写探针验证 |
| 模型侧扩展 | `extension/hacknet-player.ts`、`src/game/player.ts`、`src/game/protocol.ts` | 注册精简 `hn_*` 工具并做 `tool_call` 白名单守卫；客户端参数预校验与紧凑 JSON 格式化 |
| 游戏内桥接 | `bridge/*.cs`（`HnpfMcpBridgePlugin.cs`、`BenchPipeServer.cs`、`BenchRuntime.cs`、`BenchMethods.cs`、`MenuHandlers.cs`、`HubAdapter.cs`、`MailAdapter.cs`、`JudgeTracker.cs`、`StorageIsolation.cs` 等） | NamedPipe 监听与角色 ACL、单主线程泵与跨帧协作操作、原生动作执行、锁存 Judge 与失败标记落盘 |

---

## 3. 关键设计决策与理由

下面每一条都说明**为什么现在这么设计**，以及它带来的代价或边界。

### 3.1 自包含 C# 桥接，不编译上游 MCP server

- **决策**：`bridge/` 完全独立编译，不依赖 `vendor/hnpf-mcp` 的任何 `.cs` 文件，只借鉴协议格式。
- **理由**：上游 HNPF-MCP 包含 `computer.get`（拿密码/防火墙答案）、`flags.set`、`MissionSubmit` 等大量调试/作弊接口。只要它们编译进同一个 DLL，模型就有潜在调用面，而且上游代码质量与生命周期不可控。自包含后，**上游作弊方法在二进制里根本不存在**。
- **代价**：邮件解析、任务板接取、终端缓冲等逻辑需要我们按 Hacknet/Pathfinder 真实内部 API 自行维护（用 Mono.Cecil 和离线 fixture 锁定调用序列）。

### 3.2 双 token 角色隔离与最小 RPC 面

- **决策**：玩家 pi 环境变量只放 `playerToken`（只能调 10 个 `bench.*`），控制端持独立的 `controlToken`（额外可调 `bench.judge`、`menu.status`、`menu.start_vanilla`）。NamedPipe DACL 限当前用户与 SYSTEM，连接在 `auth` 时绑定角色，服务端每次请求校验 `BridgeAcl`。
- **理由**：模型即使完全操纵了玩家 pi 进程内的扩展逻辑（例如通过提示注入让模型拼出自定义参数），也无法直接连管道查询判胜状态或触发 `menu.start_vanilla` 重开账号——它连控制 token 都没有。
- **边界**：游戏内 bridge 需要知道两个 token 才能验真，所以 `ControlToken` 也保存在副本的桥接 `.cfg` 中。它之所以对模型安全，是因为模型**没有任何文件读取或 shell 工具**（这是纵深防御，不是对同机恶意进程的文件加密）。

### 3.3 单主线程泵 + 跨帧协作 + 过期取消

- **决策**：只在 `Game1.Update` Postfix 中驱动请求队列；耗时操作实现为 `IBenchCoopOp`（命令 `CommandOp`、输入 `InputOp`、截图 `CaptureOp`）按帧推进 `Tick()`。每个请求带 `expiresAt`，超时/取消触发 `cancel`，未开始即过期或已取消的请求直接丢弃，响应按请求 ID 去重缓存。
- **理由**：
  - 旧版在 `Executor.OnUpdate` 和 `MainMenu.Update` 同时消费同一队列，切屏 0.5 秒过渡期菜单泵抢走 `bench.*` 回 500，导致健康对局被误判基建错误。
  - 超时 mutation 如果不在服务端做时效拦截，会在游戏卡顿恢复后“幽灵执行”一条几小时前（几十秒前）的指令，破坏游戏状态。

### 3.4 原生动作路径与输入握手（不绕过游戏规则）

- **`hn_cmd` 走 `Terminal.currentLine` + `Terminal.executeLine()`**，并在主线程检查 `bootingUp`、`inputEnabled`、`canRunContent`、`inputLocked`、`visible` 与 `preventingExecution`。
  - 为什么不用游戏代码里的 `os.runCommand`？因为后者绕过终端当前行缓冲与部分输入检查，且在后台线程尚未跑完时就立即返回。原生路径让命令经历与真人敲键盘一致的解析和锁定逻辑。
  - `cd ..` 允许（Hacknet 教程本身就这么教），黑名单改为精确命令名匹配（20 个），禁止首 token 带 `/` 或 `\` 防止 `./mcp` 绕过，同时把不走 debug 门控的内部初始化重入命令 `FirstTimeInit...` 封死。
- **`hn_input` 等消费者就绪后再投递下一字段**：Hacknet 的 `Programs.login` 在后台线程里每 ~4ms 轮询一次 `commandsRun()` 计数，计数变化后才读取 `lastRunCommand`。如果在它还没把第一次计数值存进局部变量时就塞入密码，密码就会被当成用户名消费（或程序永久傻等第三次输入）。
  - 现在用 Harmony 挂钩 `Terminal.commandsRun()` 记录每个后台线程最近一次读到的计数值与连续出现次数；当某个线程在 200ms 内连续 ≥3 次观察到同一计数（达到第 3 次时，消费者必然已捕获上一次值并进入等待下一轮循环）才写下一字段并调 `executeLine()`，随后等待计数值真实增长再发下一项。
  - **边界**：如果零售版编译时内联了 `runCommands.Count` 而绕过 `commandsRun()` 方法体，Harmony Postfix 不会触发。此时 `InputOp` 在超时后返回 `polling_not_ready` 而不是死锁——这一点列入 Windows 实机必查项（见 5.2）。在 Mac Wine 验证中给 Mono 传了 `MONO_ENV_OPTIONS=--optimize=-inline` 确保不内联，3 次真实 `login` 的 `fields: [用户, 密码]` 握手全部成功无 `polling_not_ready`；Windows 原生 Mono JIT 的默认内联行为仍需在 Windows 单独实测（若内联需按 §5.2 备选挂钩方案处理）。
- **`skipIntro` 的教程关闭不走终端文本命令**：实机确认新账号 `AdvancedTutorial` 前几步（含“Connect to your own computer”步骤）会把 `terminal.visible` 设为 `false`、`inputLocked` 设为 `true`，期望真人去点网络地图绿圈；此时桥接按原生输入前置条件必然拒绝 `kill PID`，旧 `session.ts` 循环每 3 秒重试直到超时。现在 `session.ts` 在检测到 `AdvancedTutorial` 存在时调用控制端专用的 `bench.tutorial { action: "close" }`，由 `BenchMethods` 在主线程执行与 `Programs.kill` 完全相同的非终端三步（`os.write` 结束提示 → `tutorial.Killed()` → `os.exes.RemoveAt`）：全部 Flag（`TutorialComplete`）、首封邮件和 UI 解锁都由游戏自身的 `AdvancedTutorial.Killed()` 写入，代码不写任何 Flag，且只对 control 角色开放（玩家角色 403）。

### 3.5 命令完成判定：后台线程计数 + 输入态 + 静默窗口

- **决策**：结合 `OS.threadExecute` 的活跃后台线程计数与终端静默窗口判定 `completed`；检测到 `preventingExecution` 且输入握手就绪时提前返回 `awaiting_input`（让 `login` 一轮返回用户名提示，不必补 `hn_screen`）；超过 `maxWaitMs` 仍在跑则返回 `running` + `partial: true`。
- **理由**：旧版固定 120ms 静默窗口小于 `rm`/`scp` 等命令 200ms 的 `Thread.Sleep` 间隔，经常提前宣称完成，迫使模型在文件没拷完时执行后续步骤。现在不再靠猜静默，而是看真实后台执行线程；同时超时不无限卡死工具，而是把“还在跑”的事实明确交还给模型，由模型用 `hn_wait` 自主决策。

### 3.6 有序序列号终端缓冲与紧凑观测

- **决策**：`TermLog` 同步 `os.terminal.history` 并为每行维护单调 `seq` 和 `clearEpoch`（`Terminal.reset` 时递增并清缓冲）；所有动作和 `hn_screen` 返回统一结构的观测（含 `cwd`、`inputLocked`、`shells`、`proxy`、精简进程/节点列表、`tutorial`）加 `lines` 增量。
- **理由**：旧版客户端对比两次全量文本快照，遇到滚动回绕或截断就重复/丢行；按 4 KiB 字节硬切 pretty JSON 会产生非法 JSON 且优先切掉排在后面的 `shells`/`proxy`。现在增量读取无歧义、对象结构完整、`lines` 保留最新尾部，动作类工具直接返回最新状态与增量，减少模型来回刷 `hn_screen` 的开销。

### 3.7 稳定句柄与原生任务/邮件语义

- **邮件与回复**：句柄（如 `m12`）用引用相等绑定具体 `FileEntry`（带引用哈希防地址复用），执行前验证引用仍在收件箱中。`list` 只给 `{ id, subject, sender, unread }`；`read` 剥离 `#%#` 内部附件编码，解析成结构化附件并支持字符分页。
  - `hn_reply` 设置好当前邮件上下文后，按顺序对 `currentMission` 和去重后的 `branchMissions` 调用游戏原生 `MailServer.attemptCompleteMission`，支持分支任务与 Pathfinder 的任务挂载语义；只在第一个成功后停止。异常时比较调用前后任务引用与 `hasFinished` 区分“副作用中报错但实际已完成”与“未推进”，绝不谎报或二次触发 `isComplete`。
- **任务板**：`listing:` 绑定稳定句柄并区分文章（`kind: "article"`，不可接）与合同；CSEC `MissionHubServer` 用精确 `contract:<regId>`（由游戏原生函数计算，不用字符串包含匹配）并提供 `read`。
  - 接取前在服务端先做完所有检查：当前连接状态与 `activeUserName` 已登录、`settings.sys`/`net64.sys` 前置文件存在、当前没有进行中的 `currentMission`、前置 `postingAcceptFlagRequirements` 全满足、目标对象仍在列表指定位置。全部通过后才调原生 `board.acceptMission(...)`，避免旧版“先把状态改乱再抛异常，却告诉模型接取失败”。

### 3.8 锁存式 Judge 与退出前失败标记

- **决策**：进程内状态一旦达成就单调锁存（latch），不因后续状态指针变化而丢信号：
  - **胜利**：钩住 `EndingSequenceModule.CompleteAndReturnToMenu()` Postfix 并每帧检查 `Flags.HasFlag("Victory")`，两者任一命中即锁存，记录当时的游戏内时间并写出 `victory.json`。
  - **游戏内失败（追踪团灭 `traced`）**：实机 IL 核对确认，无论是原版 `TraceDangerSequence.Update` 自然超时，还是 Pathfinder 5.3.4 `PreventSkippingETAS.ETASGameover`（钩在 `rebootThisComputer`/`thisComputerCrashed` 上的 Postfix），处决序列都是先调 `CancelTraceDangerSequence()`（**立即把 `state` 从 4 重置回 0、`IsActive` 清 false**）再调用 `Game.Exit()` 终止整个进程。因此仅靠 `Game1.Update` Postfix 里查 `state == 4` 永远抓不到（`state` 已被清 0），等进程退出后 runner 只能看到无标记的子进程退出。
    - 现在主锁存点是 **`Microsoft.Xna.Framework.Game.Exit` 的 Harmony Prefix**：`CheckFrame` 每帧记录 `TraceDangerSequence` 活跃时间（`IsActive || state != 0`），当 `Game.Exit()` 被调用且当前 OS 在近 5 秒内追踪序列活跃时，立即锁存 `traced` 并在 `Exit()` 返回前**同步原子写出 `game-over.json`**（runner 退出回调据此判 `game_over` 而不是 `infra_error`）。
    - `OS.thisComputerCrashed` 与 `OS.rebootThisComputer` 的 **Prefix**（先于 Pathfinder Postfix）只在追踪活跃时锁存 `traced`。**绝不能把非追踪状态下的 `thisComputerCrashed` 当 `crashed` 团灭**：IL 证实 `OS.LoadContent` 开局会调 `rebootThisComputer`，后者内部调用 `thisComputer.crash()` → `thisComputerCrashed()`（开局 `gameTimeMs=0` 时就会触发）；普通 `reboot` 蓝屏重启也是可存活、可继续游戏的正常操作，锁存 `crashed` 会把每局开局和正常重启误判成团灭。
  - **里程碑**：钩 `ActiveMission.finish` 按任务实例引用去重累计完成数；教程完成结合 `TutorialComplete` Flag 或（未开初始教程 + 无教程进程 + 未在 boot + 收件箱已有邮件）的稳健条件判断。
- **理由**：旧版看 `reloadGoalsSourceFile` 文件名是不是 `CreditsMission.xml`，那是片尾字幕滚完回主菜单时才设置的瞬态值，而播片阶段模型被 runner 催“不行就放弃”，导致即将通关的局被判成 `gave_up` 拿 0 分。而 Pathfinder 在追踪失败时会直接 `Game1.Exit()` 杀掉整个游戏进程——不在杀进程前把“这是被追踪团灭”同步落盘，runner 只看到子进程退出，根本无法区分模型失误与游戏崩溃。

### 3.9 失败分类、通过率分母与里程碑部分分

- **分母规则反映“这是不是模型的账”**：
  - `game_over`（追踪/崩溃）、`gave_up`、开跑后的 `cancelled` 都是模型（或操作员对模型的干预）导致的未完成，**计入通过率分母**，杜绝“把团灭藏进 infra_error 刷高通过率”。
  - `infra_error` 是机器/桥接/协议故障，不计入分母，但**在报告里单独列出数量**，防止大量基建错误被悄悄吞掉。
  - `preflight_failed` 发生在第一个模型 prompt 被接受之前，说明这局根本没开始，不写入 `results.jsonl`。
- **部分分只用于进度衡量，不改通关定义**：在尚无模型完整通关的阶段，如果非胜即 0，榜单所有模型都是 `0.0%` 且同分，看不出谁在进步。因此用 `min(0.7, tutorialDone*0.1 + min(30, missionsFinished)*0.02)` 给部分分，但**通过率严格只认 `status === "success"`**，部分分单独作为 `Mean score` 展示。
- **放弃与续推保护**：`hn_give_up` 先做一次限时 judge 复核（已胜利则判 `success`）；自动催模型继续的 `agent_settled` nudge 在模型已请求放弃、结局播片进行中或已发生游戏内失败时抑制，避免把模型推向错误终态。

### 3.10 单飞 Judge、非致命遥测与先因优先收尾

- `runJudge` 任意时刻最多一个在途请求（定时器与工具结束事件共享同一个 Promise），连续失败累计达到阈值（6 次）才判 `infra_error`；judge 返回的存档根必须落在本次 `runDir` 内。
- token 用量主要从 `message_end` 的 `usage` 本地累加；`get_session_stats` 仅低频（5s）校准且失败不致命。`events.jsonl` 走异步队列批量写盘，写失败只告警一次并停止写文件，绝不中断正在进行的对局。compaction 期间的模型回合不计入正常生成 TPS。
- `finish()` 实现**第一次终局原因胜出**；一旦进入清理阶段，所有迟到的回调、RPC 错误和 judge 结果一律忽略（不会再出现 `status: "success"` 却挂着 `"Bridge closed."` 错误信息的自相矛盾记录）。清理时并行停止 pi 和游戏（只做 ≤300ms 的尽力 `abort`），不再串行等 11 秒 RPC。

### 3.11 内核互斥锁与 Job Object 替代锁文件

- **决策**：用 `Local\HackingBench.GameRuntime.v2` Windows 命名互斥锁保护整个运行/setup 关键区（在 preflight 和 setup 之前获取），并为 owned 的 pi 与游戏 PID 挂载 `KILL_ON_JOB_CLOSE` Job Object。废弃 `setup.lock`、`active-run.lock` 文件。
- **理由**：`.lock` 文件在进程崩溃后残留，用户必须手动删文件才能再跑，而且“检查文件不存在→创建文件”存在竞态。内核互斥锁在持锁进程退出或崩溃时由 Windows 自动释放（包括 `WAIT_ABANDONED` 正常接管）；Job Object 保证工作台被强杀时孤儿 pi 不会留在后台继续向 API 发请求烧钱。

### 3.12 非循环存档隔离与全量指纹分组

- **存档隔离**：`get_FullFolderPath` 改为直接返回真实字段 `FolderPath`；`GetFolderPath` 重定向用 `Path.Combine(envDocuments, specialFolder.ToString())`，保留不同 SpecialFolder 的独立子目录且所有指向原指令的分支目标有效。启动时用真实写入→磁盘核对→读回→删除探针验证，而不是“拿 getter 和环境变量比相等”。
- **补丁 v3 的 IL 展开正确性（真实零售版实机抓出的问题）**：把 `call GetFolderPath`（5 字节）原地扩为 `box` + 6 条指令（约 25 字节）时，Mono.Cecil 写出不会自动把跨插入点的 `br.s` 短跳转放大为 `br`——零售版 `Hacknet.exe` 的 `HostileHackerBreakinSequence.GetBaseDirectory()` 因此曾出现 `br.s IL_fffffff7`（`InvalidProgramException`），导致 **`PathfinderAPI` 在 BepInEx 加载阶段就报 `Error loading [PathfinderAPI 5.3.4]` 而未初始化**（小规模合成夹具遇不到这么密的短分支，所以离线 L3 漏掉了）。修复：`patch-game.ps1` 在插入前先记录原后继指令 `oldNext`，把所有指向 `oldNext` 的分支和 `switch` 项重定向到替换序列的最后一条 `n6`（防止 `cond ? GetFolderPath(...) : fallback` 的汇合跳转绕过拼接指令、留下栈类型不匹配），插入后把该方法体内全部 `ShortInlineBrTarget` 原地替换为对应长分支 opcode（`Operand` 引用不变，写出时 Cecil 按新长度算位移）。
- **全量 provenance**：`harnessSpec` 哈希所有 bridge 源码、`patch-game.ps1`、`session.ts`（开局与 `skipIntro` 语义所在处；旧列表里的 `terminal.ts` 已删除移除）、jail prompt/速查/参数构造、命令策略、玩家动作与观测格式化、协议 DTO、`hacknet-player.ts` 工具 schema/描述以及目标/协议/知识/观测/`skipIntro`/上下文/窗口参数；`content` 覆盖 `Content` 任务/脚本与插件二进制清单。`models.json` 写入的 `thinking` 用模型真实 `thinkingLevelMap` 经 `clampThinkingLevel` 收敛后的**生效值**，报告按生效值分组。

---

### 3.13 批量矩阵调度、统计口径与崩溃安全恢复

无人值守批量跑 `(model × 参数 × repeat)` 时，手动 `/start` 的单次结果模型不够用：既要防止把基建失败算成模型失败，又要在进程被强杀后精确恢复而不重复花钱。设计取舍如下（使用方式见 README 第 7 节）：

- **每次尝试复用标准 `RunController`，但矩阵结果与全局榜单物理分离**
  - 矩阵只是在外层循环创建全新的单次 `RunController`（本身保持单次使用不变量），并传入矩阵私有的 `resultsFile = runtime/matrices/<planId>/results.jsonl`，而 `runtimeDir` 保持原项目 `runtime/`（让 `runs/<runId>/` 和副本互斥锁路径照常工作）。
  - **理由**：手动 `/start` 的 `results.jsonl` 是长期榜单，不该被几百次批量重复实验刷屏；同时矩阵报告需要知道“哪些结果属于本矩阵计划”，混在一个全局文件里按时间切分不可靠。分离后各管各的，跨口径也绝不会误混。
- **确定性 `runId` + append-only 后写覆盖，消除双写一致性竞态**
  - 不用“调度器写一份自己的账本、runner 再写一份 `results.jsonl`”的两套账本（两份文件在强杀时必然存在一边写了一边没写的窗口）。矩阵只认 `results.jsonl` 和 `runs/<runId>/result.json` 这一份数据源。
  - 逻辑 `(slotId, repeat, infraTry)` 哈希出确定性 `runId`（`m-` + 32 位 hex）。恢复时按 `runId` **后写覆盖**归约：
    - 若 `result.json` 已原子写出但 `results.jsonl` 还没追加（崩溃恰好落在中间），下次启动直接补记并采纳该 `result.json`——已完成的工作绝不重跑。
    - 若 `result.json` 尚未写出（中途被杀），残缺目录移入 `voided-runs/` 后干净重跑同一 `runId`；`results.jsonl` 末尾无换行的半截行通过字节偏移只读到上一个 `\n` 自动跳过，下次追加前先补 `\n` 隔离。
    - 同一逻辑槽因中断复用了相同 `runId` 重跑时，新结果行在 append-only 文件末尾自然覆盖旧的 `cancelled` 行（保留原始审计行，不改历史文件内容）。为此每次重跑前会把旧 `runs/<runId>` 目录先移入 `voided-runs/`，避免新旧事件日志混在一起。
- **`cancelled` 在矩阵里专属于“操作员中断”**
  - 单次 runner 里 `cancelled` 只由 `stop()` 产生；矩阵只在收到外部 `signal`（Ctrl+C/SIGTERM）时调用 `stop()`。暂停预算耗尽、401/400 非重试错误、异常取消都统一走新增的 `RunController.failInfrastructure(reason)` 判为 `infra_error`（或开局前的 `preflight_failed`）。
  - 这样恢复逻辑无需猜测就能精确区分：`cancelled` 一律视为操作员中断 → **不计模型失败、不占补跑预算、重跑该次**；`infra_error`/`preflight_failed` 计入 `1 + infraRetries` 的有限补跑预算。非外部 `signal` 导致的意外 `cancelled` 兜底改判 `infra_error`，保证任何非中断路径都会推进槽位预算、数学上必然有限步终止。
- **有限预算 + 多轮推进循环 + 开局前熔断，根除无限重试循环**
  - 调度循环采用多轮扫描（`while (madeProgress)`）：每轮按 `repeat` 轮次交错访问各 cell 的未完成逻辑槽，每个未完成槽跑 1 次尝试。`madeProgress` 只在本轮真正执行了尝试时为真——由于每次非中断尝试都让该槽的非取消记录数 +1（上限 `1 + infraRetries`），循环有严格上界，同时保留跨 cell 交错执行以降低时间漂移偏差。
  - 额外加一条与预算独立的**连续 `preflight_failed` 熔断**：连续 3 次尝试开局前失败且中间无任何进入模型游玩的尝试，立即停止整个批次返回 `partial`（退出码 1）。这是针对“环境坏了但进程没崩”（例如 Steam 路径失效、平台不对）的快速失败保险。
- **`planId` 只哈希决定单次运行身份的字段**
  - `planId` 哈希只含 `name` 与各 cell 的 `slotId`、`repeat`、合并校验后的 `BenchConfig`。单价 `pricing`、`kValues`、`pausePolicy`、`infraRetries` 都不进哈希——改了它们只是改变计费展示或补跑策略，已有运行结果完全有效，应当直接续跑；而任何影响模型行为的配置变化都会生成新 `planId` 另开目录。两个解析后 `BenchConfig` 完全相同的 cell 直接拒绝。
- **无偏组合估计与真实成本口径**
  - `pass@1` 与 `report.ts` 同分母（排除 `infra_error` 和 `preflight_failed`，含 Wilson 95% CI）；`pass@k = 1 - C(n-c,k)/C(n,k)`、`pass^k = C(c,k)/C(n,k)` 用乘积形式 `∏ (r-i)/(n-i)` 计算，避免大组合数溢出，且 `n < k` 时不外推（返回空值）。除总体合并值外同时给出 cell 间无权平均的 macro pass@1，防止部分 cell 未完成时 pooled 指标误导。报告支持按 `goal` 分组（为 M4 多任务切片预留了数据模型）。
  - 成本估算基于新增的 `usageTokens`（从 `message_end` 的 input/output/cacheRead/cacheWrite 精确累加），并且**累加所有原始非中断尝试（含基建重试消耗）**，不把重试花掉的钱藏起来；缺细分 usage 时明确标记近似。

### 3.14 工具合批与并行执行边界（利用模型的并行工具调用，同时不踩共享终端）

- **pi 1.12 的两条原生规则**：`pi-agent-core` 默认 `toolExecution: "parallel"`，但只要同一 assistant 批次中**任意一个**工具声明了 `executionMode: "sequential"`，**整批**改走顺序执行；无论并行还是顺序执行，批内所有 `toolResult` 消息都会按模型发出的调用顺序在**下一次唯一一次 LLM 请求**里一起送回模型。
- **Hacknet 的物理约束**：只有一个共享 `os.terminal` 和全局 `connectedComp`（当前连接 IP）。两条 `hn_cmd` 并发在物理上不可能同时在一个终端敲命令（桥端 `_commandOpActive` 会对并发第二个 `bench.command` 返回 `busy` 拒绝）；而 `hn_hub` 读的是 `connectedComp` 上的任务板（若和 `connect` 并发会读错机器），`login`/`hn_input` 占着同一个提示符状态。
- **因此按工具做静态二分，不需要运行时猜测**：
  - **并行集（`executionMode: "parallel"`）**：`hn_screen`、`hn_wait`、`hn_mail`（`text+image` 时再加 `hn_screenshot`）。两两并发均安全：`hn_screen`/`hn_screenshot` 是只读快照/帧缓冲；`hn_wait` 在扩展进程内本地计时，结束后只调一次只读 `bench.screen`；`hn_mail` 只读写全局 `MailServer` 玩家收件箱的 `FileEntry`（不碰 `os.terminal`、不碰 `connectedComp`，且在 C# 主线程泵内同步完成，不同邮件的句柄与正文互不冲突）。
  - **串行集（`executionMode: "sequential"`）**：`hn_cmd`、`hn_input`、`hn_hub`、`hn_shell`、`hn_tutorial`、`hn_reply`、`hn_give_up`。模型发出的批次里只要混入其中任何一个，整批自动严格按模型列出顺序执行——模型想一次发 5 个 `ls` 或 6 个 `hn_hub read` 时，依然顺序安全地跑完并把 5/6 份结果合进 1 次模型往返（实测 `hub read` 单次桥耗时仅 ~15ms，6 次串行才 ~100ms，合批省下的模型往返远重于桥内并发收益）。
- **扩展侧不再设全局 `queue`**：`ensurePlayer()` 用单飞 `connectPromise` 保证并发冷启动也只创建 1 条 `Bridge` 连接（桥客户端内部按请求 `id` 多路复用）；`session_shutdown` 置 `closed` 并触发内部 `AbortController` 中止进行中的连接与关闭 socket，在途请求干净 reject。服务端 `BridgeAcl.IsAllowed` 在每个请求帧独立检查角色，并发在途不影响 ACL。
- **统计与计时口径**：`RunController` 的 `toolStarts` 本来就是以 `toolCallId` 为键的 `Map`（并发安全），`steps`/`errors` 逐次更新；`toolMs` 是各工具时长**累加值**（并行批内相互重叠，不是墙钟跨度），跨模型端到端对比应读 `wallMs` 与 `gameTimeMs`。`SYSTEM_PROMPT` 明确告知模型上述两档批处理语义，引导模型对独立查看合批、绝不把“依赖上一调用结果才能决定”的步骤塞进同一批。
- **协议隔离层补充**：`src/game/bridge.ts` 支持 `tcp://` 与命名管道/Unix socket 端点；在 macOS Wine 开发环境下，通过 `tools/mac-wine/`（被 Git 跟踪并纳入 `tsc`）用 DI 替换 `RunnerDependencies` 的游戏会话/环境检查/互斥锁 seam 接入正式 `RunController`，桥协议、ACL、双 token、judge 与玩家扩展全部是生产代码原样复用。

### 3.15 Skill 版（`skills/hacknet-benchmark/`）：无框架、用户自带 agent 自写工具的基准形态

- **定位**：主框架测的是“工具笼中的裸模型”（pi `--no-tools` + 固定 `hn_*` 工具 + `RunController` 编排）。Skill 版面向另一种诉求：**用户用自己的 agent 自行跑 benchmark，我们不提供框架，也不喂现成工具**——agent 必须自己阅读协议规范并编写自己的客户端与辅助工具。它测的是**端到端 agent 系统**（模型 + 工具构建能力 + 自身 agent 框架），因此 `result.json` 固定写 `runner: "skill-edition"`，聚合时绝不与 `RunController` pi-jail 成绩混桶。
- **刻意最小化的交付面**：skill 目录下唯一可执行脚本是 `scripts/proctor.py`（纯 Python 3.8+ 标准库，**内部私有内联**了 control 用的 `BridgeClient`，不引用任何共享玩家库）。没有任何 `hb.py`/工具函数/示例 bot 发给玩家。我们只管三样东西：
  1. **规则**：`SKILL.md` 写清行为红线、L0/L1 知识边界、胜负与放弃语义；同时保留**不依赖客户端自觉的服务端硬边界**——C# 桥 `BridgeAcl` 对 player token 只放行 10 个玩家 `bench.*` 方法（`bench.judge`/`menu.*`/`bench.tutorial close` 一律 403），`CommandPolicy` 在游戏服务端拦 20 个作弊/调试命令与路径/控制字符注入，`StorageIsolation` 校验独立存档根与写探针，`JudgeTracker` 在游戏进程内锁存胜利与失败标记。
  2. **标准**：`references/wire-protocol.md` 给出完整 JSONL-over-pipe/socket 协议 v2 规范（帧格式、`auth`、`id`/`expiresAt` 幂等缓存与取消语义、各玩家 RPC 的入参/返回/`status`/`reason`），外部 agent 拿文档就能用任意语言自写客户端；`references/scoring-and-comparability.md` 规定 `computeScore` 里程碑公式（与主框架 `vanilla-victory-milestones-v2` 完全一致）和分母口径（`game_over`/`gave_up`/`timeout`/`agent_exited`/`cancelled` 计入分母，`infra_error` 排除但在 `statusCounts` 单列）。
  3. **计时器与裁判（`proctor.py`）**：`controlToken` 只在 proctor 进程内存，**绝不写入 `--out-dir` 下任何文件**；`player-session.json` 只含 `playerToken`。开钟前完成存档探针、建号与教程收尾（`skipIntro` 关闭走 control-only `bench.tutorial close`，墙钟 `wallMs` 不计这段启动开销而记入 `harnessStartupMs`；`skipIntro: false` 则把原教程留给玩家自己完成）。正式开钟后 `wallMs` 用 `time.monotonic()`，拉起 `--agent-cmd` 的时刻严格在开钟之后；judge 按 `--judge-interval` 在独立 control 连接上轮询。判团灭时先查 `game-over.json` 标记再判 `infra_error`（即使进程退出后管道失联也不把追踪团灭误判基建故障）。放弃信号用纯文件约定：玩家自己往 `$HNB_GIVE_UP_FILE` 写 `{"reason": "..."}`（建议临时文件 + rename），无需给 agent 任何 `give_up` 工具。
- **聚合与口径可比性**：`proctor.py aggregate` 扫描任意多个 `result.json`，按 `(runner, agentLabel, modelLabel, knowledge, observation, skipIntro, goal)` 分桶算 `n`（排除 `infra_error`）、pass@1、Wilson 95% CI、平均分、中位墙钟和状态分布。`L0` 仍然把 `references/cheatsheet.md` 留作受限策略参考（`SKILL.md` 不含策略提示，与主框架 `SYSTEM_PROMPT`/`CHEATSHEET` 切分一致），但 Skill 版 agent 通常有宿主 shell——若不用容器/VM/沙箱限制读文件，L0 不读策略和防读 XML 存档属于提示级约束。沙箱部署方式（容器内只挂载 skill 目录与 `player-session.json`、不挂载游戏存档目录与 proctor 目录）见 `skills/hacknet-benchmark/README.md` §6。
- **与并行工具调用的关系**：Skill 版不替 agent 决定并行还是串行调用——协议层允许只读请求多连接并发，`bench.command` 在桥端有 `_commandOpActive` `busy` 保护；模型若自带并行工具调用能力（如 `dsflash1214`），它可以在自己写的客户端里自行决定并行拉取邮件/观测与串行排布终端命令的策略。

---

## 4. 基准效度与已知局限（读榜单前必看）

即使工具完全不作弊，一个基准也可能**测的不是你以为的能力**。当前设计有以下几个明确局限：

1. **预训练背题（最大的效度威胁）**
   Hacknet 原版战役的剧情、任务结构、部分固定密码/凭据和经典解法在公开攻略中大量存在。被测模型可能在训练时背过关卡解法，而不需要在游戏里真正做侦查和推理。
   - **当前分数能说明什么**：模型在 Hacknet 原版战役上的执行速度、长程任务完成度与工具交互稳定性。
   - **当前分数不能说明什么**：模型面对未知网络拓扑、未见过的认证机制或全新谜题时的泛化渗透能力。
   - **解决路径**：见路线图 **M4**（原版 checkpoint 切片 + 参数化私有任务池）。

2. **游戏内随机性与缺少种子配对**
   Hacknet 新账号生成的部分网络节点 IP、文件名或凭据带有随机性。当前没有显式固定并记录每次尝试的游戏 RNG 种子，所以模型 A 和模型 B 各自玩的随机副本难度可能不完全一致。多次重复采样（M3）可以用大数定律摊平随机性；更严格的对照评测需要记录并复用同一种子（M4）。

3. **墙钟包含模型思考与网络延迟**
   `wallMs` 记录真实墙钟（符合速通直觉），但推理慢的模型思考时游戏里的追踪计时器也在走。比较“纯游戏操作效率”时应同时参考 `gameTimeMs`、`steps`、`tokens`；比较同模型不同日期的成绩时要注意 API 服务商当时的响应延迟与排队状况。

4. **暂停不冻结游戏**
   `PAUSED`（等待 `/retry`）期间玩家不发请求，但游戏内的后台进程、代理过载、追踪序列仍在按真实时间推进。这是为了保持游戏规则一致、不奖励靠断线逃避追踪的行为。暂停前已濒死的对局恢复后仍可能立刻团灭，这是预期行为。

5. **L0 与 L1 是不同先验条件**
   `L1` 附带了经过人工整理的正确命令速查（含代理过载战术与任务工具用法），`L0` 要求模型自己通过游戏内 `help` 探索。两组结果按 `knowledge` 分桶，不能直接拿 L1 的通关率去踩 L0 的表现说模型退步了。

6. **部分分只覆盖“教程 + 完成任务数”，不区分任务权重**
   邮件自动交付的小任务和复杂渗透主线任务在 `missionsFinished` 里都记为 1。它是粗粒度的进度代理指标，不是精确的主线剧情完成百分比。

7. **同一固定战役重复 N 次只能估计“重复运行稳定性”，不能消除背题或任务单一性**
   `bun run bench` 的 `pass@1` 与 `pass^k` 假设同一单元内的各次重复是独立采样（模型 API 采样温度、游戏内随机网络生成带来独立性）。但如果模型已经把固定关卡答案背熟，把同一个固定关卡跑 100 次仍然只是在测背题执行稳定性，不会提高对未知任务泛化能力的证据强度；而且抽样的有效样本 `n` 会因为 `infra_error` 剔除而变化，小样本下 `pass@k` 在 `k` 接近 `n` 时置信度很低（所以公式在 `n < k` 时不给数，并要求同时阅读 Wilson CI 与样本数 `[c/n]`）。

---

## 5. 验证策略与当前矩阵

### 5.1 四层验证金字塔

| 层级 | 覆盖内容 | 运行平台 | 当前状态 |
| --- | --- | --- | --- |
| L1 静态与单元测试 | `tsc --noEmit`（含 `tools/**/*.ts`）、`bun test ./test`（**212 个测试，24 个文件**：含状态机/恢复/计分/锁与 provenance/矩阵强杀恢复、`agentLoop` 驱动的扩展并行批次测试、`test/skill-edition.test.ts` 的 Skill 版裁判+自写外部客户端集成测试、Wine 启动器 `flock` 含 `SIGKILL` 自动释放测试） | macOS / Linux / Windows（Bun ≥1.4.4） | **macOS（Bun 1.4.5）已通过** |
| L2 真实 pi 集成 smoke | `smoke:pi`、`smoke:tui`、`smoke:e2e`、`smoke:matrix`（真实控制器 + pi 1.12.0 子进程跑 4 次矩阵尝试：分桶、503 自动恢复→game_over、ACL、usage 成本、重复调用零重跑、CLI dry-run） | 同上（无需游戏） | **macOS + pi 1.12.0 已通过** |
| L3 离线 IL / 补丁与纯逻辑测试 | Roslyn 编译 `bridge/*.cs`；Mono.Cecil 核对 IL 结构不变量；C# 纯逻辑在 .NET 8 执行断言；`patch-game.ps1` 对合成程序集打补丁后由 .NET JIT 实际执行；`check-mission-board.ps1` 合成夹具核对 | 开发机（Roslyn / Cecil / pwsh）+ Windows（`check-terminal-history.ps1` 32 位） | **离线编译、IL、JIT 补丁与合成 mission-board 已在开发机通过**；`check-terminal-history.ps1` 待 Windows |
| L4 真实游戏 GUI smoke | `smoke:game`（基础、`--skip-intro`、`--skip-intro --campaign`） | **仅 Windows + Steam Hacknet** | **Windows 版 `smoke:game` 尚未实机跑过**；同一 bridge v2 + 离线补丁 v3 在 **macOS Wine/FEX 游戏副本**上已通过 `tools/mac-wine` 跑通 `skipIntro` 与 `skipIntro: false` 启动、双 token 403 ACL、玩家教程按钮推进，以及纯玩家脚本 `campaignFixture` 打到完成 `Point Clicker`（`judge` 实测 `missionsFinished: 10`、`tutorialDone: true`），`hn_screenshot` 玩家抓帧非黑 |
| L5 真实模型基准评测 | 真实模型完整战役、矩阵重复评测、checkpoint/防背题任务集 | **仅 Windows**（开发期可用 `tools/mac-wine/run_real_model.ts` 在 Mac Wine 上实跑单模型） | **完整通关未完成**。tokenswitch `deepseek-v4.1-flash-1214` 已在 Mac Wine 真游戏上跑通无人干预实机局（8 分钟预算局完成 10 个任务、187 次工具调用、`score=0.3`、0 次 provider 暂停；20 分钟基线与 Wine Mono 线程挂起死锁根因见 §5.2.1 下方说明） |

### 5.2 Windows 实机验收清单（M1 的通过标准）

在 Windows 机器上按顺序执行，全部通过即完成 M1 的前半部分：

```powershell
bun install --frozen-lockfile --ignore-scripts
bun run check
bun run smoke:pi
bun run smoke:tui
bun run smoke:e2e
bun run setup
bun run smoke:game
bun run smoke:game --skip-intro
bun run smoke:game --skip-intro --campaign
powershell -ExecutionPolicy Bypass -File scripts/check-mission-board.ps1
powershell -ExecutionPolicy Bypass -File scripts/check-terminal-history.ps1
```

同时用真实运行或补充定向 smoke 核对以下 **7 个本机无法验证的耦合点**：

| # | 检查点 | 通过标准 / 失败时的修法方向 |
| --- | --- | --- |
| 1 | 存档重定向与写探针 | 游戏 XML 存档实际写入 `runs/<id>/documents/<SpecialFolder>/`，judge `saveRoot` 在 `runDir` 内；Steam 原目录与系统 `Documents\Hacknet` 无新增文件；探针文件测完已删除 |
| 2 | 新账号创建时序 | `menu.start_vanilla` 调 `StartNewGameForUsernameAndPass` 同步返回后立即检查 `sman` 中已出现该用户名的未退出 `OS` 实例；若游戏内部是异步加入屏幕列表，需把检查改为短暂跨帧轮询（不超过 3 秒） |
| 3 | 教程完成判定 | 完整开场与 `--skip-intro` 两条路径下最终 `tutorialDone` 都为 `true` 且收件箱有任务邮件；若 `TutorialComplete` 不是真实 Flag 名，确认回退条件（`!initShowsTutorial && 无教程进程 && !booting && 收件箱非空`）在教程正常 kill 后必然成立，必要时按实际 Flag 名补齐 |
| 4 | `login` 输入握手 Hook 有效性 | 用 `hn_input` 传 `fields: ["用户名", "密码"]` 对真实 SSH/login 节点一次登录成功，不返回 `polling_not_ready`。若失败且确认是 `commandsRun()` 被内联：改在 `Programs.login` 线程或 `runCommands` 列表变更/读取点挂钩记录消费进度，不再依赖计数方法本身 |
| 5 | 后台命令线程计数 | 对 `SSHCrack.exe`（长耗时）、`rm`（200ms 步进）、`scp`（步进）执行 `hn_cmd`：`SSHCrack` 未超时前保持 `running`，`rm`/`scp` 在真实完成后才返回 `completed`；若 `OS.threadExecute` 挂钩漏掉某类执行入口导致提前 `completed`，补齐对应 `OS.execute`/`Terminal` 执行重载的计数 |
| 6 | 团灭落盘与胜利锁存 | 故意触发追踪超时让 Pathfinder 关掉游戏进程：结果必须是 `status: "game_over"`、`gameOverReason: "traced"` 而非 `infra_error`，`game-over.json` 存在且时间戳早于进程退出。通关触发 `CompleteAndReturnToMenu` 时 judge `completed/victory` 为 `true` 且写出 `victory.json` |
| 7 | CSEC、多分支邮件、截图与内核回收 | 登录 CSEC 后 `hn_hub` 能 `list/read/accept` 且锁定合同被拒；多分支邮件 `hn_reply` 推进对应分支；`hn_screenshot` 返回真实游戏画面非黑屏；强杀（`taskkill /F`）工作台进程后，其挂载的游戏和 pi 子进程全部被 Job Object 带走，命名互斥锁立即可被下一次运行获取 |

#### 5.2.1 七耦合点在 Mac Wine 真游戏上的实测对照（不替代 Windows 验收）

| # | 在 macOS arm64 + Wine/FEX 游戏副本上的实测结果 | 尚未覆盖 / 仍需何处验证 |
| --- | --- | --- |
| 1 | **已验证**：`menu.status` 返回 `isolated: true`、`remoteStorage: false`；`save_bench*.xml` 与 `Accounts.txt` 真实写入 `runDir/documents/MyDocuments/My Games/HacknetPathfinder/Accounts/`；适配器 `wineToHostPath` 映射后 `saveRoot` 位于 `runDir/documents` 内且非空 | Steam 原目录/个人 Documents 指纹比对脚本在 Windows 上的断言（`smoke-game.ts` 内置） |
| 2 | **已验证**：10 次以上独立进程冷启动 `menu.start_vanilla` → OS 就绪全部一次成功（模型局、soak、教程与战役 smoke 零时序失败） | — |
| 3 | **`skipIntro` 已验证**：`tutorialPresent: false`、`TutorialComplete` Flag 为真、`judge.milestones.tutorialDone === true`、收件箱收到 Bit `First Contact` 并可正常回复。**`skipIntro: false` 部分验证**：启动就绪 `tutorial.canContinue === true`，玩家 `continue` 按钮与 `connect` 命令均能推进教程文本 | `skipIntro: false` 不借任何 control 关闭路径、纯靠玩家命令把教程完整走完到 `TutorialComplete` 的全流程 |
| 4 | **已验证**：多字段 `hn_input` 传 `[username, password]` 在 `Entropy Asset Server` 与 `Entropy Contract Database` 一次登录成功（`Username :` 提示符经原生 transition 切到目标 `cwd`），无 `polling_not_ready`；非 prompt 状态输入被拒绝 | — |
| 5 | **已验证**：`SSHCrackExe`/`FTPBounceExe`/`PortHackExe` 正常出现在 `processes.exes` 并被 `idle()` 等到退出后才继续 `porthack`；`rm *`（~4s 步进动画）与 `scp`（~1.6s 多步）在真完成后才返回；shell 代理过载 `overloadTicks` 递减到 `proxyActive: false` | — |
| 6 | **部分验证（含重要机制修正）**：① 实机验证非 CSEC 被动追踪耗尽只执行 `thisComputer.crash(ip)` 本机蓝屏重启（重启后自动恢复连接），全程 `judge.gameOver === false`（修复了把普通崩溃/重启误判团灭的风险）。② IL 确认原版非 CSEC 追踪不会退出进程，只有 `TraceDangerSequence`（需 `CSEC_Member` 进入 ETAS）与 Pathfinder `ETASGameover` 会调 `Game.Exit()`；桥已改在 `Game.Exit` Prefix 于追踪近 5s 活跃时同步原子写 `game-over.json`（修掉 `CancelTraceDangerSequence` 先把 `state` 清 0 导致轮询永远抓不到的缺陷），`smoke:e2e` 已验证 `trace marker + 进程退出 → status=game_over, reason=traced, 计入分母` | **正向 `Game.Exit` 追踪杀进程端到端实机落盘**（需推进到 `CSEC_Member` 的真实账号触发 ETAS 超时）与完整通关 `victory.json` 实机锁存 |
| 7 | **大部分已验证**：`Entropy` 私板未登录 `hub list` 被拒（`/Log in/`）、`article` 板 `canAccept: false` 且 `accept` 抛 `/article board/i/`、过期/伪造 `listing:` ID 被拒、接取后板面即时减少且重复接取被拒、原生任务邮件投递链接；多分支邮件 `hn_reply` 对不匹配答案返回结构化 `not_accepted`（不误判 `completed`）；`hn_screenshot` 玩家 token 抓到清晰非黑画面。优雅 `close()` 后进程组清理干净无残留 | **CSEC `contract:` 私板**实测；多分支回复的**正确定向分支值**推进实机断言；Windows Job Object / 命名互斥锁在 `taskkill /F` 下的强杀回收（Mac 开发适配层无 Job Object，依赖 `launch_bench_game.py` 超时看门狗兜底） |

**20 分钟串行基线与 Wine Mono 世界暂停死锁根因（实测与迭代验证）：**
- `ds41flash20m`（串行工具扩展、`tokenswitch/deepseek-v4.1-flash-1214`、L1、`skipIntro`、20 分钟预算）在模型已完成 **14 个任务**（`steps: 213`、`tokens: 11.56M`、`score: 0.38`）后，于活跃墙钟 **547.3s** 提前判为 `status: "infra_error"`（`Bridge judge unavailable: Bridge request timed out: bench.judge`，`providerPauses: 0`）。
- 取证链路：`relay.log` 证明中继持续把请求写进 NamedPipe 但管道无响应；BepInEx 日志零 `Pump error`；存档目录残留写了一半的 `.xml.tmp`（1096 KiB 整数块）；主线程、`StreamWriter` 写盘线程与 NamedPipe 请求消费线程在同一毫秒一起静止且无任何 C# 异常——所有托管线程被一次未完成的 GC 世界暂停（STW）同时卡住，TCP/命名管道监听线程在原生层仍接收字节。
- **第一轮假设被证伪（保留记录避免重蹈）**：起初以为是默认并发 GC（`sgen (concurrent by default)`，`marksweep-conc`）的问题，只改 `MONO_GC_PARAMS=major=marksweep`、仍保持 `MONO_THREADS_SUSPEND=coop` 跑并行局 `ds41flash-par20m`——**依然在完成 `Back to School` 切歌（`Started song loader thread`）后于活跃墙钟 662.3s 冻结为 `infra_error`**（停前推进到 14 任务、`steps: 317`）。证明问题不在“并发”与否，而在 **`coop` 纯协作式 STW 本身**：只要某个托管线程阻塞在原生阻塞调用（2.5MB `StreamWriter` 存档写盘、`MusicManager` 后台歌曲加载线程的 `ContentManager.Load`、NamedPipe IO）里长期达不到协作安全点，`coop` 的 STW 世界暂停就永远等不到全部线程停稳。另外 IL 证实 `MusicManager.transitionToSong` 每次新建无锁后台线程执行 `loadSong()`（并发 `ContentManager.Load` 与非线程安全 `loadedSongs` Dictionary 写），频繁切歌叠加原生 IO 阻塞放大了该风险。
- **第二轮假设（`hybrid` 信号挂起）同样被证伪**：`libmono` 支持 `coop` / `hybrid` / `preemptive`；`hybrid` 改用 POSIX 异步信号 + `ucontext` 挂起（不依赖 ptrace/DR7），独立压力测试 16 秒内完成 2109 次强制 `GC.Collect()` 世界暂停而 4 个写盘线程全部正常退出（`HYBRID_STRESS_OK`）。但在真实游戏 `ds41flash-hybrid-par` 20 分钟局中，`MONO_THREADS_SUSPEND=hybrid` + `major=marksweep` **仍在活跃墙钟 421.0s（9 个任务）再次冻结**报同样的 `bench.judge` 超时 `infra_error`。结论：这台 Mac Wine/FEX 开发环境存在**非单一 GC 参数导致的偶发主线程停滞**（3 次冻结中 2 次伴随 `Started song loader thread` 切歌后台线程，1 次在 `start_vanilla` 新歌加载，且有一次纯脚本在同样 `Back to School` 节点跑完 90 秒未冻结），根因尚未最终定位。已把默认环境变量恢复为最小基线（`MONO_THREADS_SUSPEND=coop`，`MONO_GC_PARAMS` 仅按 `HB_MONO_GC_PARAMS` 显式覆盖时传入），不把未证实的开关当成修复交付。
- **并行批次在冻结前的吞吐证据仍然有效**：`ds41flash-par20m` 在累计消耗 ~1156 万 tokens（与串行基线冻结前几乎相同）时完成了 **317 次工具调用 vs 串行 213 次**（动作密度提升 **~23%** 按墙钟、**~55–57%** 按 token 归一化：`ds41flash-par20m` 在 `sec:570` 处 262 步/9.2M tokens 也一致更高），说明并行工具批次确实提高了模型单轮动作产出密度，只是被底层 Wine 主线程停滞提前截断。
- **桥泵自身加固（保留）**：`bridge/BenchRuntime.cs` 将 `JudgeTracker.CheckFrame` 与 `TickOps` 包进各自独立的 try/catch（10s 限频日志），确保桥自身观测/统计代码抛异常也不会饿死 `DispatchNew`；该 DLL 已用 Roslyn 4.8 重编（`0` 错误警告，`AnyCPU`）。
- **后续根因突破（管道收发改为专用后台 `Thread`，已落地实测）**：`bridge/BenchPipeServer.cs` 原先用 `Task`/`ThreadPool` 跑 `ReadLineAsync`/`WriteAsync` 管道收发；Wine Mono 的异步管道 IO 会占用阻塞线程池工作线程，Mono ThreadPool 一旦在 FEX LKD 下注入/调度卡壳，所有客户端的 `SendLoop` 都拿不到线程发送结果，主线程塞进 `_outbox` 的响应无人写出（TCP 与 NamedPipe 保持连接、进程存活，但所有桥请求超时——正是上述 3 次“冻结”的共同特征）。现改为 **1 条专用监听 `Thread` + 每客户端专用读/写 `Thread` 执行同步阻塞 IO（`PipeOptions.None`）**，彻底绕开 ThreadPool；主线程 `Send` 只做无锁队列 `Enqueue` + 信号释放，绝不阻塞。配合启动器禁用交互式 WineDbg 崩溃弹窗（`ShowCrashDialog=0`），实测将桥无故障连续运行大幅拉长：`ds41flash-dedthread-par` 20 分钟局连续游戏内时间推进到 **1037.2s（17.3 分钟）**，**前 379 次工具调用 `errors: 0`**，推进到 **15 个任务、`score: 0.4`**。约 17.8 分钟处出现模型端 60 秒 token 零增长的流停滞，随后 judge 连续超时按 `infra_error` 归类（不计入通过率分母，矩阵可按 `infraRetries` 补跑）。
- **并行工具批次的同模型实机对照收益（`deepseek-v4.1-flash-1214`，L1、`skipIntro`）**：
  - 串行旧扩展（`ds41flash20m`）：213 次工具调用分布在 209 条含工具 assistant 消息里（分布 `{1:208, 5:1}`），合批只省下 **4 次 LLM 往返**，并发重叠执行的工具调用为 **0 次**。
  - 并行批次扩展（`ds41flash-dedthread-par`）：384 次工具调用分布在 284 条含工具 assistant 消息里（分布 `{1:236, 2:25, 3:2, 4:15, 5:4, 6:2}`，**48 个多工具批次**），合批共省下 **100 次 LLM 往返**（每次模型调用平均工具数 1.02 → 1.35），并有 **44 次工具调用真实并发重叠执行**。模型自发组合的典型批次为 `('hn_wait','hn_mail')`（17 次——邮件读取不再排在计时器后面干等，减少等待返回时间）与 4 个一组的 `hn_cmd`（14 次——在唯一共享终端按序安全执行不抢提示符，但结果合并成一次后续模型请求，减少等待返回次数）。
- 公平性与使用边界：这类运行期主线程冻结被判为 `infra_error` 并**排除出通过率分母**（不把环境故障算到模型头上）。在 Mac Wine 上跑长局（>6 分钟）需预期这一已知平台风险；正式长跑评测建议在 Windows 原生环境验证，或把开发期 Mac Wine 单局时长控制在稳定窗口内（≤4–5 分钟的多轮 smoke 在本机全部稳定通过）。
- **Mac Wine 严格单实例约束（实测发现并已加锁）**：本机 `WINEPREFIX` 与 `bench-game` 目录被所有进程共享，并发启动第二个 Wine 游戏会报 `mono_os_sem_timedwait: mono_win32_wait_for_single_object_ex failed with error 50` 导致游戏 Mono 初始化失败、中继端口永不监听，且第二个启动器会覆写共享的 `BepInEx/config/com.HnpfMcp.Bridge.cfg` 与 `Settings.txt`。为此 `launch_bench_game.py` 在写任何共享配置**之前**获取内核级非阻塞排他 `flock`（`.wineprefix.lock`），冲突时立即抛错拒绝启动（绝不进入开局），进程正常退出或被 `SIGKILL` 强杀时由内核自动释放锁（无死锁文件残留），已在 `test/mac-wine-adapter.test.ts` 用独立子进程实测通过。TS 适配器侧跨进程互斥因此统一由该启动器锁兜底。
- **Skill 版升级为“发个 GitHub 仓库链接就能跑”的形态（自包含准备 + 双读者规则 + 离线可验凭据）**：`skills/hacknet-benchmark/` 目录现在完全自包含（根目录 `SKILL.md` 带 frontmatter 可直接作为独立 GitHub skill 仓库的根），既可发主仓链接+子目录，也可把整个目录推成独立仓库。**`SKILL.md` 拆为双读者**：新增 §0 `Organizer bootstrap`（写给拿到 GitHub 链接的 agent：Windows 自动探测 Steam 库 `libraryfolders.vdf`、区分 Mode A 考别人 CLI 与 Mode B 测它自己下场、Mode B 只等 `<out-dir>/CLOCK_STARTED` 文件而不读 proctor stdout），原 §1–§5 保持玩家红线不变（红线新增禁止找 `HNB_RECEIPT_SEED` 或读 proctor stdout 日志）。**`proctor.py` 新增纯 Python 标准库自举**（`scripts/` 依然只有 `proctor.py` 一个脚本）：`prepare` 子命令与 `run --steam-dir ... --game-dir ...` 一条命令完成固定 SHA-256 下载 Pathfinder 5.3.4 与 Roslyn 4.8.0（zip-slip/符号链接/体积上限校验）、排除存档/BepInEx 拷贝隔离副本（不动 Steam 源目录）、跑 `PathfinderPatcher.exe`、执行内嵌的离线补丁 v3 PowerShell（Mono.Cecil）、编译 skill 自带可审计的 `bridge-src/*.cs`（单测强制与主仓 `bridge/` 字节一致）为 `BepInEx/plugins/HnpfMcpBridge.dll`，按源码指纹缓存复用，并顺手修掉了旧 `--launch-exe` 在未传 `--pipe` 时被前置参数检查误拒的 bug。同时新增 **commit–reveal HMAC 凭据**：开钟前落盘 `run-commit.txt`（`sha256` 承诺），`judge.jsonl` 每条采样与终局判定构成 HMAC-SHA256 链、`result.json` 带 `resultMac`，随机 `seed` 只在内存、退出时才以 `HNB_RECEIPT_SEED` 打印到 stdout（从不写盘），任何人可用 `proctor.py verify --run-dir ... --seed ...` 离线核验（明确边界：防局中伪造/事后改单文件，不防掌控全机文件系统事后整包重造）。诚实限制：`prepare`/`--launch-exe`/Windows NamedPipe 仅支持原生 Windows，纯逻辑与 mock 外部进程的全流程已在本机单测覆盖，但**尚未在 Windows 实机执行过**。
- **Skill 版在真实游戏上的端到端验证（Mac Wine，`proctor.py` + 外部自写 socket 客户端，全程零 Bun/pi/`RunController`）**：`proctor.py` 完成 `menu.status` 隔离探针、建号与 skipIntro control 关闭（`harnessStartupMs` ≈ 60.7s，不计入 `wallMs`）后开钟并拉起外部 agent 目录里的自写客户端；该客户端仅用 `socket`+`json` 按 `wire-protocol.md` 以 player token 鉴权，确认 `tutorialCompleteFlag: true`/`tutorialPresent: false`，读 Bit 邮件正文，执行 `bench.command` `ls` 成功，并验证 `bench.judge` 和 `bench.tutorial close` 均被桥服务端判 **403**；随后向 `HNB_GIVE_UP_FILE` 原子写 `GIVE_UP`。proctor 判定 `status: "gave_up"`、`score: 0.1`（`tutorialDone` true、`missionsFinished: 0`）、`inPassRateDenominator: true`（`wallMs` 562.8ms、`gameTimeMs` 1343ms）。`outDir` 下 7 个文件扫描 `controlToken` 为 **0** 命中，玩家子进程 env 不含 `HNB_CONTROL_TOKEN`。同局运行中另起第二个 `launch_bench_game.py` 被 `flock` 在写配置前拦下，收尾后本测试游戏进程零残留。Windows `--launch-exe` / `\\.\pipe\` NamedPipe 路径已实现但尚未在 Windows 实机跑过（已在 Skill `README.md` §8 如实标注）。

---

## 6. 路线图

按依赖关系排序；后续里程碑不绑定拍脑袋的日期，只定义**交付内容**和**验收标准（Definition of Done）**。

### M1 — Windows 实机基线打通（最高优先级，一切后续工作的前提）

- **目标**：确认 pi 1.12.0、自包含 bridge v2、离线补丁 v3 和 `bun:ffi` 内核所有权机制在真实 Windows + Steam Hacknet 环境完整工作。
- **交付内容**：
  - 跑完 5.2 全部命令与 7 项耦合点检查，把发现的 API/时序差异修到代码与测试里。
  - 在真实游戏 GUI 上跑一次最小 `bun run bench` 矩阵（例如 2 个不同 cell 各 `repeat: 2`），确认 Windows 下单机游戏互斥锁在相邻矩阵尝试之间正常交接、Job Object 无跨局残留、产物写入 `runtime/matrices/<planId>/` 且不碰全局 `results.jsonl`。
  - 为已暴露出的实机差异补充对应的单元测试或合成 IL 测试，防止以后回归。
  - 更新 README / PLAN 的验证矩阵，把对应项目标记为 Windows 已验证。
- **验收标准**：5.2 全部命令退出码为 0（`doctor` 无 `problems`），7 个耦合点全部满足通过标准。

### M2 — 真实模型战役通关与基线校准

- **目标**：用真实模型跑通至少一次原版完整战役，验证从开局到片尾的胜利判定链路，并建立第一组可比较的模型基线。
- **交付内容**：
  - 选用 1–2 个支持工具调用与长上下文推理的模型（`L1`、`text`，`skipIntro` 两种模式各测）进行无人干预实跑。
  - 检查片尾 `EndingSequenceModule` 推进对音频播放状态的依赖（`SoundEffectInstance.State` 是否卡住导致结局无法自然滚完）——若原版需要真实声卡或特定音频状态，确认在测试机上的可靠触发条件。
  - 把成功局与典型失败局（被追踪、资源耗尽死循环、卡邮件）整理成可离线复盘的诊断样例。**离线时间线摘要工具已落地**：`src/core/timeline.ts` + `bun run start timeline <runDir> [--max-rows N] [--json] [--out file]`（只读 `events.jsonl`/`result.json`，按 `toolCallId` 配对开始/结束、计算跨度与错误/未完成/压缩统计、脱敏并去 ANSI 控制符、保留首尾折叠中段，`--max-rows` 非法输入直接报错，有 `test/timeline.test.ts` 覆盖）。
- **验收标准**：至少 1 次完全无人工干预、工具调用全部来自模型自身的运行以 `status: "success"`、`score: 1` 结束；结果文件与 `leaderboard.md` 字段完整且没有口径歧义。

### M3 — 批量矩阵调度与统计化报告（✅ 核心已完成；Windows 真游戏矩阵验收并入 M1）

M3 的调度器、恢复状态机、统计指标与报告均已落地（源码在 `src/core/matrix.ts` 与 `src/core/matrix-runner.ts`，CLI 为 `bun run bench <matrix.json> [--dry-run]`，示例在 `examples/matrix.example.json`，设计与取舍见 §3.13，使用说明见 README 第 7 节）。

**已完成的交付与验证证据（macOS，无游戏窗口）：**

- 矩阵 JSON 经 zod + `configSchema` 校验，串行执行（`concurrency` 仅允许 1），计划级 PID 锁防多进程重复跑同一 `planId`（活 PID 拒入、死 PID 自动回收、finally 必释放）。
- 只对 `infra_error` / `preflight_failed` 按 `infraRetries` 补跑，模型真实成败绝不重跑；支持 `pausePolicy` 自动恢复暂停（401/400 不盲重试，耗尽判 `infra_error`）；连续 `preflight_failed` 3 次熔断防空转。
- 报告包含 `pass@1`（Wilson CI）、无偏 `pass@k` 与全对 `pass^k`、pooled 与 macro 两种总体口径、按 `goal` 任务粒度与按单元粒度、以及包含重试消耗的 token 成本估算，输出 `report.md` + `summary.json`。
- **M3 原定验收标准已在 Mac 超额实测通过**：
  - 20 逻辑槽（2 cell × 10 repeat）矩阵先后经 **4 个独立子进程**执行，前 3 个分别遭遇 **`SIGKILL`（中途写一半 JSONL + 残缺目录）**、**`SIGKILL`（`result.json` 已写但 `results.jsonl` 未写）**、**真实 `SIGINT`（优雅停止退出码 130）**，最后第 4 个进程续跑完成。断言物理执行次数精确等于理论值 **24 次**（22 次基础含 2 次正常基建重试 + 2 次被杀/中断重跑 + 已落盘结果被采纳 **0** 次重跑），最终代表结果精确为 12 success / 5 game_over / 3 gave_up（`pass@1 = 12/20 = 60%`），分桶无混、全局 `results.jsonl` 未产生、`results.jsonl` 残缺行安全恢复、锁文件清理完毕。
  - `smoke:matrix` 用**真实 pi 1.12.0 子进程与真实扩展**跑通 4 次矩阵尝试：跨单元 thinking 分桶（wire 上 `high` 有 `reasoning_effort`、非推理 `off` 无）、503 耗尽重试 → `PAUSED` → 矩阵自动 `resume()`（不重放 `hn_cmd`）→ 追踪团灭判 `game_over` 保留部分分、双 token ACL、usageTokens 与成本计算、再次调用同一已完成矩阵 **0 次**重跑，以及 CLI `--dry-run` 预检退出码与 100% 只读（不建目录、不写文件）。

**仍未做、明确归属其他阶段的部分**：在 Windows 实机上对**真实 Hacknet GUI**跑 `bun run bench`（已并入 M1 交付清单）；跨多台 VM 并行跑矩阵属于 M5 多机扩展范畴，单机 M3 有意坚持 `concurrency = 1`。

### M4 — 防背题任务集与参数化切片（解决最大效度威胁）

这是把项目从“原版游戏速通器”升级为**严肃安全推理基准**的关键一步。建议分两步走：

1. **阶段 A：原版战役 Checkpoint 切片（工作量可控，先落地）**
   - 从干净开局人工（或脚本化正常玩法）推进到若干代表性关卡节点，导出**独立账号 XML 存档快照**并脱敏/校验，作为测试夹具（例如 6–10 个切片：入门侦察、首个提权、破解防火墙、代理过载链、多节点跳板任务、Entropy/CSEC 合同、终局前的关键任务）。
   - 每个切片作为一个独立 `taskId` 与 `goal`（例如 `checkpoint-entropy-v1`），开局把对应存档快照放进本次隔离的 `documents` 目录并加载，judge 用**该切片的目标完成谓词**（目标 Flag、指定任务 `isComplete` 或指定的系统 admin 状态）判胜，而不是等整个战役通关。
   - 提供每个切片的“初始状态摘要与禁止事项”（例如不允许退出切片重开新游戏、不允许利用测试预设以外的机制直接 `setflag`——已由命令黑名单保证）。
   - *价值*：每次尝试只需 5–20 分钟而不是 3 小时；可以清晰定位模型卡在哪类技能上。矩阵报告已支持按 `goal` 任务粒度聚合和总体汇总；落地切片时还需让 `RunController` 支持按切片传入非默认 `goal`（目前固定写 `BENCHMARK_GOAL`）并由 `judge` 按切片谓词判胜。
2. **阶段 B：参数化私有任务池（对抗预训练记忆）**
   - 编写任务生成器（输出 Hacknet 自定义任务 XML + 目标网络配置注入，或基于 Pathfinder 支持的安全内容加载方式），在每次生成或按 `seed` 确定性生成时随机化：节点 IP 分配、账号名与密码、关键 Flag 字符串、漏洞利用顺序约束、邮件措辞与发件人伪装。
   - 答案与期望 Flag 只写入隔离的 judge 配置（控制 token 可读），**绝不进入模型 prompt、速查或桥接响应**。
   - 记录每局 `taskSeed` 到 `RunResult` 与 provenance，使不同模型可以在**完全相同的一批 `taskSeed`** 上做配对对比（paired comparison，统计功效远高于各跑各的随机副本）。
3. **同步补全游戏机制覆盖**：
   - 完成 CSEC `contract:` 与多分支邮件的自动化 smoke 场景（基于现有 `campaign-fixture.ts` 扩展）。
   - 明确 Labyrinths（`dhs:` 任务板）路线：要么完整实现其合同验收与 goal 分组，要么继续在文档中显式排除（保持当前做法）。

### M5 — 工程与强隔离增强（按实际需求择做）

- **进程退出后的断点恢复**：
  - 现状障碍：玩家 pi 使用 `--no-session`，退出即无会话文件；游戏虽有 XML 存档，但 pi 的上下文对话历史与工具调用状态不持久化。
  - 若要实现：将玩家 session 文件定向到 `runs/<id>/pi-session/`（去掉 `--no-session`），恢复时同时恢复快照存档、重启游戏加载存档并用 `pi --resume <session>` 接上原会话；必须处理“恢复瞬间重放上一个正在途中的工具调用”风险（通过 `bench.*` 响应 ID 缓存与幂等句柄校验去重）。复杂度和出错面不小，优先级低于 M4。
- **并行评测吞吐**：
  - 单机无法并行跑多个 Hacknet GUI（窗口焦点、音频会话、单机互斥锁限制）。
  - 推荐用 **多台 Windows VM / Windows Sandbox 实例**横向扩展：宿主只做任务队列分发，每个 VM 内仍跑单实例 HackingBench，天然避免同一物理机上的进程/锁耦合。
- **开箱即用的强隔离模板**：
  - 提供预配置的 Windows Sandbox `.wsb` 映射文件模板（只读映射代码、独立映射输出目录）和初始化脚本，让不熟悉 VM 配置的用户也能一键在隔离环境里跑。
- **可选时间冻结/回合模式**：
  - 仅作为独立实验模式探讨（需评估 Hacknet 内部帧计时与 `Thread.Sleep` 背景线程能否安全解耦）；不并入标准速通 goal，避免改变原版游戏规则。

---

## 7. 文档维护约定（避免文档再次变成考古现场）

为了让这三份文档一直保持“给人看的”可读性，后续修改代码时请遵守以下分工：

1. **三份文档各司其职，不互相复制大段内容**：
   - `README.md`：给**使用者/操作员**看。只写“怎么装、怎么配、命令和参数是什么意思、怎么算分、出了问题怎么办”。写当前事实，不写变更历史。
   - `SECURITY.md`：给**关心安全边界的人**看。写威胁模型、防什么/不防什么、使用注意事项和强隔离部署方法。
   - `PLAN.md`（本文件）：给**设计者/贡献者**看。只写**当前有效的设计原理与取舍、基准效度、验证矩阵和未来路线图**。
2. **实施流水账写进 Git commit message，不再追加到 `PLAN.md` 末尾**。
   改完代码后，直接更新本文对应章节里的“当前事实”（比如路线图某一步做完了，就把它从路线图移入“当前设计”或标记为已完成并给出当前状态，而不是在文件底部新加一节 `## 21. 本次修改记录`）。需要查某次改动为什么做、什么时候做的，用 `git log -p -- PLAN.md` 或 `git blame`。
3. **诚实区分验证平台与证据**。
   在文档里写“已通过”时，必须写清是在哪个平台、跑过什么命令验证的（例如“macOS 单元测试 + IL 检查通过”不等于“Windows 游戏 GUI 实机通过”）。没有跑过的行为不写“已支持/已保证”，写“设计上如何、尚待何处验证”。
