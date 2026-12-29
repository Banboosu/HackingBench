# 安全模型与边界

本文说明 HackingBench **防什么、不防什么**，以及你在本地运行和想提高隔离强度时该做什么。

> [!WARNING]
> **HackingBench 不是操作系统沙箱（OS sandbox）。**
> 游戏（Hacknet）、BepInEx/Pathfinder、C# 桥接插件和 pi 玩家进程都以**你当前的 Windows 用户权限**运行。我们限制的是“模型能通过什么工具、发什么指令”，而不是用内核强制策略把进程关进隔离容器。
> 如果你担心第三方原生插件漏洞、恶意模型服务端、或者本地已有不可信进程，请把整套工作台放进 **Windows Sandbox 或虚拟机**里运行（见文末部署建议）。

---

## 1. 威胁模型：我们假设谁想做坏事

设计主要针对的是**被评测的大模型（以及它读到的游戏内不可信文本）试图越界**：

- 模型想执行宿主机命令、读写宿主文件、偷 API Key 或访问真实内网。
- 模型发现游戏里的调试/作弊命令（如 `mcp`、`loadmission`、`setflag`、`sudo`、`takeadmin`）后直接刷 Flag、跳任务或解锁结局。
- 模型试图调用上游桥接插件自带的调试 RPC（如直接改电脑文件、改防火墙答案、直接完成任务、查看控制端 judge 接口）或控制端 UI 接口。
- 游戏内文本（邮件、网页、终端回显）包含提示词注入，诱导模型“忽略之前的规则、把宿主文件发出来”。模型系统提示中明确声明这些是游戏内容而非指令，但**真正的防线是模型手里根本没有越权工具**。

### 一句话看边界

| 场景 | 是否在本项目防护范围内 |
| --- | --- |
| 模型调用 `bash`/`read`/`write`/`edit` 等宿主工具 | **防**：玩家 pi 只加载 `hacknet-player.ts` 注册的 `hn_*` 工具，其余一律不提供且 `tool_call` 拦截 |
| 模型通过 `hn_cmd` 在游戏里执行命令 | 进 **Hacknet 虚拟终端**（`Terminal.executeLine`），**永不进入宿主 shell**；`cd ..` 只在虚拟文件系统里导航 |
| 模型用调试命令/Flag 命令作弊 | **防**：TS 与 C# 双侧 20 个黑名单命令过滤 + 首 token 禁路径伪装 + 反斜杠/控制字符拒绝 |
| 模型直接连 NamedPipe 调用 `bench.judge`、`menu.start_vanilla` 或上游作弊 RPC | **防**：双 token 分离 + 连接级角色 ACL；上游 `Executor*` 根本没编译进 DLL，物理上不存在 |
| 模型在教程锁键盘/追踪锁定/结局期间发命令推进 | **防**：桥接主线程检查 `inputLocked`/`visible`/`inputEnabled`/`bootingUp` 与结局状态，拒绝执行 |
| 游戏内文本提示词注入骗模型交出 Key | **基本可控**：Key 不在 `hn_*` 工具返回值里，模型上下文里没有 Key 明文（认证头是 pi 在 HTTP 层加的）；模型也没有读文件/环境变量的工具 |
| 游戏进程或第三方 BepInEx 插件本身有漏洞、被模型诱导利用 | **不保证防**：游戏与插件与你有相同的 Windows 权限，不在 OS 沙箱内 |
| 模型服务商（endpoint）本身是恶意的 | **不保证防**：服务商能看到发给它的全部对话、游戏观测、命令与截图（不含 Key 本身，因为 Key 就是发给它的认证凭据） |
| 同一台机器上已有恶意进程想读你的文件/内存 | **不防**：同用户进程可读取 `runtime/controller/auth.json` 与游戏配置 |

---

## 2. 已实现的防线

### 2.1 玩家工具笼（进程 + 扩展双重限制）

- 玩家是**独立的 `pi --mode rpc` 子进程**，通过 `pi-agent/` 下独立的 `models.json` 和 `settings.json` 启动，与操作员的控制面完全分开。
- 启动参数关闭全部内置能力与外部资源：`--no-tools`（preflight）或 `--tools <精确 hn_* 白名单>`，并带 `--no-extensions`（再显式 `-e hacknet-player.ts` 只加载我们的扩展）、`--no-skills`、`--no-prompt-templates`、`--no-themes`、`--no-context-files`、`--no-mcp`、`--offline`、`--no-approve`、`--no-session`。
- 扩展 `hacknet-player.ts` 在 `session_start` 和每次 `before_agent_start` 断言当前激活工具**严格等于**预期 `hn_*` 名单（`observation: "text+image"` 时多一个 `hn_screenshot`），并在 `tool_call` 钩子里拦截一切名单外调用。项目内新增的内置 `codemode`、MCP 或 `tool_search` 不会进入玩家工具集。
- 桥接客户端在玩家侧只调用 10 个玩家 `bench.*` 方法，不调用 `bench.judge` 或任何 `menu.*`。

### 2.2 桥接插件权限、鉴权与协议防护

- **自包含编译**：`bridge/` 目录独立编译成 `HnpfMcpBridge.dll`，不编译 HNPF-MCP 上游的任何 `Executor*.cs` 或 `MenuExecutor.cs`。上游能直接改电脑、改 Flag、拿密码的方法在 DLL 里不存在。
- **双 token 与角色 ACL**：
  - 玩家 token 写入游戏副本桥接配置供管道监听鉴权，并通过环境变量 `HACKINGBENCH_PIPE_TOKEN` 交给玩家 pi；**控制 token 只留在编排器进程内存里**（`GameSession.token`），玩家 pi 的环境里**没有**控制 token。
  - 管道连接在 `auth` 时校验 token 并绑定角色（`player` 或 `control`），两个 token 必须非空且互不相同。角色权限在服务端每次请求时检查：玩家角色只允许 10 个 `bench.*` 方法；`bench.judge` 和 `menu.status`/`menu.start_vanilla` 只有控制角色可用。此外 `bench.tutorial` 虽然方法名在玩家白名单内，但其 `action: "close"`（原生关闭教程）在 `BenchRuntime` 里二次校验 `Client.Role == "control"`，玩家角色调用会返回 403，玩家 `hn_tutorial` 工具的参数枚举也只暴露 `continue`/`hint`。
  - *诚实说明*：为了让游戏内 bridge 服务能校验两种身份，`ControlToken` 也写在项目游戏副本的 `BepInEx/config/com.HnpfMcp.Bridge.cfg` 中。普通模型没有读取该文件的途径（无文件/shell 工具、无 `computer.get` RPC），但这再次说明**对同机恶意进程不构成机密性保护**。
- **Windows NamedPipe ACL**：管道 DACL 只允许当前用户 SID 与 SYSTEM 访问（拒绝其他本地用户连接）。
- **单主线程泵与独立管道 IO 线程**：游戏状态读取/变更只在 `Game1.Update` 补丁中按队列处理，跨帧操作（命令等待、输入握手、截图）逐帧 `Tick`，不在游戏主线程 `Thread.Sleep` 阻塞，也没有切屏期间两个泵抢请求的问题。管道的监听、读取和写出使用各自专用的后台 `Thread` 跑阻塞 IO（不挤占 Mono `ThreadPool`）；主线程返回结果只投递到客户端各自的线程安全队列并释放信号量，即使某个客户端停止读取或断开，也只会卡住该客户端自己的写线程，绝不会拖死主线程泵或波及其他客户端。
- **超时与迟到保护**：控制端请求带 `expiresAt`，超时或取消时发送 `cancel` 通知；服务端对未开始且已过期/已取消的请求直接丢弃，不在主线程忙完后迟到执行变更操作。响应缓存防止同一请求 ID 重复执行；限制单连接未决请求数（32）与最大客户端数（32）。
- **并行工具调用下的权限与状态隔离**：玩家工具允许并行批次的只有只读/邮箱读取类（`hn_screen`、`hn_wait`、`hn_mail` 及图像模式的 `hn_screenshot`），共享终端、当前连接、hub 登录态、shell/剧情状态的其余工具保持 `executionMode: "sequential"`（同批自动按序执行）。并发请求共享同一条已鉴权的玩家 socket，扩展以单飞 Promise 保证冷启动并发只建 1 条连接；服务端 `BridgeAcl.IsAllowed(Role, req.Method)` 在读取每条请求帧时**逐请求独立检查角色**（`BenchPipeServer` 每条消息均过 ACL 再入队），并发在途不会绕过角色白名单，`bench.tutorial close`、`bench.judge`、`menu.*` 对 player token 仍返回 403。
- **Skill 版（`skills/hacknet-benchmark/`）的安全边界与主框架不同**：Skill 版把桥协议文档交给用户自己的 agent 自写客户端，因此上面两条**服务端强制防线**（player 角色逐请求 ACL + `bench.tutorial close` 403、服务端 `CommandPolicy` 命令黑名单与原生终端执行路径）以及 `StorageIsolation` 存档探针**同样生效**，agent 自写 socket 客户端也绕不过 403 和命令黑名单；Skill 版自带的 `proctor.py` 把 `controlToken` 只保存在自己内存中，从不写入 `--out-dir` 文件，并在拉起玩家进程前剥离 `HNB_*` 中所有 control 相关变量。防篡改凭据 `HNB_RECEIPT_SEED` 同样只在内存中保存、直到 proctor 退出才打印到 proctor stdout——因此 Mode B（玩家自己拉起裁判）下，对局结束前读取该日志即视为成绩作废。但 Skill 版**没有 pi 的 `--no-tools` 工具笼**：玩家 agent 通常拥有宿主 shell 权限，若不配合 OS 沙箱/容器限制其文件读取，它理论上能自行读取磁盘上的游戏 XML 存档或游戏目录里的 `BepInEx/config/com.HnpfMcp.Bridge.cfg`（该文件含 `ControlToken`）并尝试直连 control 角色——这与主框架对同机恶意进程不设机密性边界的说明一致。要拿严格可发布成绩，必须把玩家 agent 放进只挂载 skill 目录与连接信息的容器/VM 里运行（详见 `skills/hacknet-benchmark/README.md` §6）。

### 2.3 游戏命令与动作边界

- 所有 `hn_cmd` 先经 `validateCommand`（长度 1–256、20 个黑名单精确匹配、忽略 `.exe` 后缀、拒绝 `\`、控制字符与非 ASCII 空白、首 token 禁 `/`），再发到游戏 `bench.command`，服务端镜像同一套黑名单并在主线程检查游戏输入状态后调用原生 `Terminal.executeLine`。
- 桥接配置里的 `ReadOnly = false` 仅开启我们自定义 `bench.*` 所需的执行能力；上游 `AllowedCommands`/`BlockedCommands` 语义不用于保护上游 RPC（上游 RPC 已不存在）。

### 2.4 凭据、端点与目录安全

- **项目专属 `auth.json`**：原生 `/login` 写入 `runtime/controller/auth.json`，不读取也不修改你全局的 `~/.pi/agent/auth.json`。
- **批量矩阵的 Key 与只读预检**：矩阵配置文件（`matrix.json`）只写非敏感的模型/参数，**不接受也不保存 API Key 字段**（多余未知字段会被 `.strict()` 直接拒绝）。开跑前矩阵按每个 endpoint 的 ID 从 `auth.json` 预解析 Key（任一 endpoint 缺 Key 在任何尝试开跑前就报错退出，不会跑到一半才发现），Key 只传给该 endpoint 对应的玩家子进程环境；矩阵报告、`results.jsonl` 与错误日志中的错误信息都会经过 `redact` 脱敏。`bun run bench <file> --dry-run` 是**纯只读预检**：不发模型请求、不启动游戏、不创建目录、不写任何文件、不创建锁文件，也不会打印 Key 内容。
- **拒绝引用型/命令型 Key**：只接受字面 API Key（拒绝 `!command` 与 `$ENV` 变量引用语法，防止 pi 在运行时替你去执行命令或读取环境变量）。登录输入框替换为 `*` 遮罩控件（pi 1.12.0 原生 `LoginDialog` 本身仍不遮罩 `secret`）。
- **Endpoint 绑定与传输限制**：endpoint ID 由完整 Base URL + 协议哈希生成，换 URL/协议后不会复用旧 Key。
  - `validateEndpoint` 要求：非本机地址必须 `https:`；只有 `localhost` / `127.0.0.1` / `[::1]` 允许 `http:`；URL 不允许带用户名/密码、query 参数或 `#fragment`。
- **`/models` 目录拉取防护**：
  - 15 秒超时，响应体积与条数上限（最多 10000 条模型），**禁止跟随携带凭据的重定向**；拉取失败不把响应 body 打进日志（避免回显敏感信息）。
  - 只解析白名单元数据字段（`id`/`name`/`reasoning`/`thinkingLevelMap`/输入模态/`contextWindow`/`maxTokens` 等），绝不导入远端返回的 `headers`、`apiKey`、`!command` 或可执行配置。
- **本地自定义 `headers` 字段只来自操作员配置文件**：`configSchema` 允许本地 `bench.json` / 矩阵 JSON 显式写 `headers`（会明文持久化在 `bench.json` 中，并写入隔离玩家 `models.json` 的 provider 级 `headers`），仅用于兼容代理要求的非机密头（如 `User-Agent`）。**不要把 API Key 写进 `headers`**；远端 `/models` 响应里的 `headers` 依然永不导入。
- **控制面永不发模型请求**：控制面 pi 实例没有工具（`noTools: "all"`、工具调用全部 block），拦截普通文本输入与 `!` 宿主 shell，覆盖 `ModelRuntime` 推理入口为抛错，并拦截 `session_before_switch`/`fork`/`compact`。

### 2.5 游戏副本、存档与文件系统卫生

- 独立游戏副本 `runtime/game/` 从 Steam 目录复制必要文件，**不复制**已有玩家 `Accounts`/`Saves` 账号、`Reports`、`Extensions`（第三方用户扩展）、`BepInEx`（统一重装固定版本）或 Steam 崩溃/标识数据。绝不修改 Steam 原目录。
- **离线补丁 v3**：
  - 把 `Hacknet.exe`、PathfinderAPI 和 BepInEx.Hacknet 中的 `SteamAPI.Init()` 替换为 `ldc.i4.0`（强制离线，不连 Steam）。
  - 把所有单参 `Environment.GetFolderPath` 重定向到 `Path.Combine(env("HACKINGBENCH_DOCUMENTS"), specialFolder.ToString())`，让游戏及 Pathfinder 的存档/文档写入本次运行独立的 `runs/<id>/documents/<子目录>/`。
  - `LocalDocumentsStorageMethod.get_FullFolderPath` 返回真实字段 `FolderPath`，不做“getter 返回环境变量”的假重定向。
- **真实写探针验证**：启动时 bridge 的 `StorageIsolation` 检查隔离环境、无 Steam 云存档覆盖，并在目标目录**真实写一个探针文件、从磁盘读回核对再删除**。若存储根逃出本次 `runDir` 或存在链接逃逸，立即中止启动，不会继续跑。
- 运行目录路径使用 `within(root, target)` 与 `assertNoLinks` 检查，拒绝符号链接/junction（reparse point）逃逸出项目 `runtime/`。

### 2.6 进程、锁与生命周期卫生

- **从不按进程名杀游戏**：清理时只处理本项目创建并记录的 PID（游戏 exe、pi 子进程及其进程树），不会误杀你自己另外打开的 Hacknet。
- **Windows Job Object（`KILL_ON_JOB_CLOSE`）**：owned 的 pi 与游戏 PID 被挂载到工作台持有的 Job Object。即使用户直接强杀工作台（或工作台崩溃），Windows 内核也会关闭 Job 句柄并终止挂载其中的进程树，避免孤儿玩家 pi 在后台继续向 API 发请求扣费。
  - *前提与限制*：该机制依赖 Windows 的 `bun:ffi` 调用成功挂载。尚未在 Windows 实机对“强杀 `taskkill /F`”做实测回归，极端情况下仍建议在任务管理器瞄一眼有无本次 `runtime/game` 进程残留。
- **内核命名互斥锁**：全局游戏运行与 setup 共用 `Local\HackingBench.GameRuntime.v2` 命名互斥锁，从环境检查/preflight/setup 之前一直持有到子进程清理完成。持锁进程崩溃时锁由内核自动释放，不留 `.lock` 死锁文件，也没有检查-加锁的 TOCTOU 竞态。
- **批量矩阵的串行与进程卫生**：矩阵强制 `concurrency = 1`（配置写大于 1 直接拒绝），每次尝试仍由单次 `RunController` 获取上述 Windows 命名互斥锁并挂载 Job Object，且每次开新局创建全新的 `RunController` 实例。矩阵计划目录上另有一层跨平台 `scheduler.lock`（原子 `wx` 创建 + PID 存活探测）：防止两个进程同时跑同一个矩阵计划互相改写 `results.jsonl`；释放时核对自身随机 token，绝不误删他人后来写入的锁文件。Ctrl+C / SIGTERM 第一次触发优雅 `stop()` 并清理子进程（第二次立即退出）。中断的半成品目录只移动到矩阵自己的 `voided-runs/`（路径严格限制在 `runtime/` 内并校验 `assertNoLinks`），不会跨目录删改其他运行或手动单次的产物。
- **只读/非致命降级**：日志写入失败或统计轮询失败不会中断对局；日志写入磁盘前统一脱敏。
- **macOS Wine 开发适配层（`tools/mac-wine/`）不提供 Windows 级强杀隔离**：该层只是在本机非 Windows 机器上借 Wine 跑真游戏做开发的适配器，互斥锁 `acquireMutexFn` 为空实现（跨进程防止两个游戏同抢一个 Wine prefix 改由 `launch_bench_game.py` 在写共享桥配置前获取内核 `flock` `.wineprefix.lock` 保证：冲突立即报错拒绝启动，正常退出或 `SIGKILL` 均由内核自动释放），也**没有** Windows Job Object。正常 `close()`/`SIGTERM` 会对启动器进程组发信号清理游戏；若 Mac 编排器被 `SIGKILL` 强杀（`finally` 不执行），`launch_bench_game.py` 作为独立进程组的超时看门狗会在其 `--timeout` 到期时 `killpg SIGKILL` 游戏进程组，但在到期前游戏与 pi 进程可能短暂存活。Mac-Wine 环境只用于开发验证；对强杀回收与互斥隔离有硬要求时，正式跑分请使用 Windows 原生路径（或 Windows Sandbox/VM），不要依赖 Mac 适配层兜底。

### 2.7 日志脱敏与终端转义防护

- 写入 `events.jsonl`/`commands.jsonl`/`result.json` 和显示到 TUI 前，替换已知 API Key、控制 token、玩家 token，并用正则清理 `Bearer ...` 与 `sk-...` 模式。
- 渲染到终端的文本剥离 ASCII 控制序列（防恶意终端回显伪造界面或触发转义序列），并保留原有换行。
- **注意**：日志里仍保留 endpoint 域名、模型 ID 和游戏内信息；脱敏只能过滤已知的 Key 模式，不保证识别模型自己编造的字符串。**分享 `runtime/runs/` 目录前请先自行审阅。**

### 2.8 下载与供应链

- `start.ps1` 与文档推荐安装方式固定使用 `bun install --frozen-lockfile --ignore-scripts`（不执行第三方包的 lifecycle 安装脚本）。
- `bunfig.toml` 禁用自动加载 `.env` 文件（防止目录里意外放入的 `.env` 覆盖进程环境）。
- Pathfinder 5.3.4 与 Roslyn 4.8.0 下载均钉死版本、固定 SHA-256、最大压缩包大小和解压总大小，并拒绝 zip 内路径逃逸（`../`）。安装后移除 `PathfinderUpdater.dll`，运行时不自动更新游戏或插件。
- `runtime/game/BepInEx/plugins` 下的 DLL 必须精确匹配允许清单及哈希，多放一个第三方 `.dll` 都会导致校验失败并触发重建。
- 我们不执行远端返回的任何 shell 命令，不修改全局 npm/pi 配置，不提权，不改防火墙，不写注册表（DPI 感知由游戏内插件在进程内调用 Windows API 声明，不写系统清单）。

---

## 3. 日常使用的注意事项（给人看的清单）

1. **把 `runtime/` 当成敏感目录**：`runtime/controller/auth.json` 是**明文 API Key 文件**，权限继承项目目录。不要把整个项目文件夹打包发给别人或上传到网盘/GitHub；仓库 `.gitignore` 已忽略 `runtime/`，但仍请自己确认。
2. **Key 泄露了怎么办**：在项目 TUI 里用 `/logout` 删除对应端点凭据，并去服务商后台吊销旧 Key、生成新 Key。如果你怀疑 `runtime/` 已被同步到云端或其他机器，直接作废 Key 最稳妥。
3. **不要把含 `ControlToken` 的副本配置或含 Key 的日志随手外发**：`runtime/game/BepInEx/config/com.HnpfMcp.Bridge.cfg` 含当次管道 token（每次开新局会重新随机生成，对局结束即失效）。
4. **优先使用默认固定版本**：通过 `/config piExecutable` 指向来路不明的 `pi.exe` 会绕过版本检查以外的信任边界——外部 pi 会拿到 `HACKINGBENCH_API_KEY` 环境变量用于调用模型。只指向你信任且确认为 1.12.0 的二进制。
5. **中途想停就 `/stop`**：正常 `/stop` 或 `/quit` 会走完整收尾（写结果、关连接、清理进程）。虽然内核 Job Object 会在崩溃时兜底，正常停止仍是最干净的方式。

---

## 4. 需要更强的边界？用 Windows Sandbox 或 VM

如果你要评测不完全信任的模型端点、第三方原生 Mod 或希望严格隔离宿主机文件，推荐把整个 HackingBench 放进 **Windows Sandbox**（一次性环境）或专用 **Windows 虚拟机**中：

1. **准备干净环境**：在 Sandbox/VM 内安装 Windows 原生 Bun ≥1.4.4 和合法 Steam Hacknet（或把已购买的 Steam 库离线导入 VM），拉取 HackingBench 代码。
2. **不要挂载宿主机敏感目录**：不要把存有私钥、密码管理器、浏览器配置或生产代码的宿主机文件夹映射进 Sandbox/VM。若需共享，只映射一个**专用的空输出目录**用于拷回 `results.jsonl` 和报告。
3. **使用专用低权限测试 Key**：为 benchmark 单独开一个额度受限、可随时吊销的 API Key，**不要**把主力高额度 Key 带进去。VM 内关闭不必要的端口映射，模型出站只允许 HTTPS 到你的模型接口。
4. **在 VM/Sandbox 内运行**：在里面的 Windows PowerShell 中运行 `.\start.ps1`、`/login`、`/start`。即便游戏内桥接或第三方原生组件出现未知漏洞，爆炸半径也被限制在一次性 VM/Sandbox 内。
5. **跑完即焚**：Sandbox 关闭即销毁全部状态；VM 可用快照回滚，只留下你显式拷出的成绩文件（拷出后也检查一下 JSONL 文本内容再打开分享）。

---

## 5. 发现安全问题时

本仓库处于本地研究/实验阶段。如果你发现模型能通过现有 `hn_*` 工具绕过命令策略、桥接 ACL、路径校验或读取到宿主秘密，请整理最小复现步骤（所用的 `hn_*` 参数、游戏阶段、返回内容），通过仓库维护者指定的私下渠道报告，**不要在公开 issue 里附带真实 API Key 或未打码的 `auth.json`**。
