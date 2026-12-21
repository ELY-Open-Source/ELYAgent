# Ely Agent Desktop PRD

Dec 10, 2026 · @Zachary · 2026-12-11 按实验结果修订 · 2026-12-17 加自动化、MCP、技能与输入区修复（六家对比见 `docs/research.md`）

Ely Agent Desktop 由三部分组成：每台机器上常驻的 Rust 守护进程 Ely Core，NSH 写的桌面和手机前端，以及连接远程机器用的二选一通道。Core 通过 ACP 驱动 10 个编码 agent CLI。默认是单 agent 对话，勾选 Goal 和 Swarm 才启用持续运行和多角色工作流。

章节顺序就是实现顺序：先验证，再做核心、工作流、前端，最后做远程连接。

## 范围

做 12 件事（10–12 于 2026-12-17 加入）。Core 支持 Linux、macOS、Windows，前端支持 macOS、Windows、Linux、iOS、Android。

1. Core 常驻后台，前端关闭后会话继续运行；桌面前端关窗后留在系统栏。
2. 默认是单 agent 对话：选机器、目录、agent 和模型，发消息。
3. 支持 10 个 agent CLI：Claude Code、Codex、Antigravity、OpenCode、pi、omp、Devin、Grok Build、Factory、Kimi Code。自动检测已安装的，用户决定启用哪些 agent 和哪些模型。
4. Goal 开关：按任务清单持续运行到全部完成；连续 3 轮无进展判定为卡住；可设轮数上限与 token 预算，到达即卡住。
5. Swarm 开关：按工作流启动多个角色，主 agent 用 `ely ask <角色>` 同步咨询只读 Worker。
6. 工作流和角色由用户定义：可新建、编辑、复制、删除，并指定默认工作流。内置默认是 advisor、reviewer、writer 工作流。
7. 追问：带着主会话的当前状态提问，只读，不写入主会话。
8. 文件：只读目录树、文件查看、改动文件的 diff。
9. 多机器和手机：Cloudflare 和 Tailscale 两种连接方式选一种，Tailscale 在 Ely 里登录，不需要安装 Tailscale 应用；桌面前端连本机不需要任何配置。
10. 自动化：人在侧栏的自动化页、或主 agent 经 Ely 自带的 MCP 工具直接创建定时任务；到点由 Core 在指定文件夹开新会话运行，前端关闭时照常运行。
11. MCP：在设置里配置 MCP 服务器，Core 经 ACP 交给每个会话的主 agent（Worker 与追问见核心「MCP」），10 个 agent 用同一份配置（实验 10 实测三个主力，其余按 ACP 规范传入、未实测）。
12. 技能：按会话的 agent 读取它的技能目录（Claude Code 是 `.claude/skills`，其余是 `.agents/skills`，用户目录与会话文件夹两处）下的 SKILL.md，在设置里启用或停用，在输入区的 `/` 里调用；主 agent 也能自取。

不做，共 9 项（2026-12-15 按修改意见调整，理由见各项）：

- 代码写死的流程状态机。流程由工作流里的 prompt 驱动。worktree 与并行开发者第二阶段重议：同目录只能跑一个会话，用户会先撞上这条。
- 可写的 Worker。只有主 agent 能改文件。只读 Worker 是 Ely 的差异点。
- 为每个 CLI 各写一套原生适配，暂时保留全部走 ACP。先补齐 ACP 已在发而 Core 丢掉的数据和未声明的能力；之后只为 Claude Code 和 Codex 考虑原生通道（插话、对话回退）。额度用尽不等原生通道：Core 按错误原文等到重置，见工作流一节。
- 终端、编辑器、文件增删改。终端暂缓：扩大远程攻击面，等权限分级后再做。
- 分支、合并、暂存等 git 操作界面。只做每轮检查点、本轮改动卡片、提交、推送与建 PR。
- 手机推送通知。轮次结束和需要处理时先做桌面通知。
- 账号系统、多用户、团队协作。
- Web 端、应用商店上架、后台静默更新。应用内更新由用户在设置页按下：Windows 与 macOS 下载并安装，Android 打开 APK 下载链接，Linux 打开发布页，iOS 不做（iOS 每次发版经 TestFlight 分发，不上架 App Store）。
- 前端离线缓存。机器离线时它的会话显示为不可用。

## 架构

&#91;embedded content: 架构 · 前端、3 条通道、每台机器上的 Core\]

前端只和 Core 通信，Core 是唯一启动 agent 的进程；hub 只转发，不解析内容。仓库分 4 个目录：

- `core/`：Rust，Ely Core。
- `tailnet/`：Go，基于 tsnet 的 Tailscale 助手进程，随 Core 分发。
- `hub-cloudflare/`：TypeScript Worker，自包含。
- `app/`：NSH 前端；`ext/` 里是手机端内嵌 Tailscale 的 Rust 封装。

## 先验证

动手前先跑 10 个实验，每个不超过半天（实验 10 于 2026-12-17 加入）。任何一项不通过，先改本 PRD 再写代码。下文把 claude、codex、agy 称为三个主力。

| # | 实验 | 通过标准 |
| --- | --- | --- |
| 1 | 用 ACP 驱动三个主力：建会话、收流式输出、杀掉进程后续接 | 三个都续接成功；claude 下项目里的技能可用 |
| 2 | 其余 7 个 CLI 按核心一节表里的命令做 ACP 握手并跑一轮 | 7 个都返回流式输出 |
| 3 | claude 主会话正在跑工具时，对它分叉并提问 | 得到回答；主会话不中断，记录里没有新增内容 |
| 4 | 在 Worker 会话里让 agent 执行 `touch probe.txt` | 三个主力下文件都没有生成 |
| 5 | 在主 agent 里执行一条阻塞 480 秒的 shell 命令 | 三个主力都不杀掉它 |
| 6 | 用 ACP 会话配置项设置模型和思考强度 | 三个主力都按设定值运行 |
| 7 | NSH 虚拟列表放 10,000 行并持续追加；创建系统栏图标 | Omarchy 上滚动保持 120 FPS，图标在 Waybar 可见 |
| 8 | 用部署按钮在免费 Cloudflare 账号上部署带 Durable Object 的 Worker | 部署成功，过程中提示填写 `HUB_SECRET` |
| 9 | 内嵌 Tailscale：Core 的 tsnet 助手在 Linux、macOS、Windows 各起一个节点；NSH 手机应用在 iOS 和 Android 上链接 libtailscale 并在应用内登录 | 手机没有安装 Tailscale 应用也能连上三台机器；Core 拿到对端的登录名；应用切到后台再回来后连接恢复 |
| 10 | 经 ACP 的 `mcpServers` 把一个 stdio MCP 服务器交给三个主力（新建、续接、分叉），让 agent 调用它的工具；把一份 SKILL.md 正文作为文本块随消息发出 | 三个主力在新建与续接后都调用成功，分叉副本能列出该工具；agent 按技能正文执行。另记录四项，结果写进本 PRD：`ask` 与 `plan` 模式下 MCP 工具调用是否经权限请求；只读 Worker 里是否经权限请求；Windows 上命令路径含空格时能否启动；三个主力是否自己读 `.agents/skills` |

**结果（2026-12-11，实验 10 为 2026-12-17，记录在 `docs/experiments.md`）。** 6 项按标准通过（1、3、4、5、6、10），4 项环境阻塞（2、7、8、9）。环境阻塞的实验，已测部分照常进入实现；挡住的只有下表最后一列，那些条目在验收时记 `[!]`，直到补齐条件复测。实验 1、3、4、5、6 只在本机 Windows 上跑过，实验 2 在 Windows 与 Omarchy，实验 7 只在 Omarchy；Linux、macOS 上的 agent 行为在验收时核对（TASKS T43）。

| # | 结果 | 对本 PRD 的改动 | 挡住的条目 |
| --- | --- | --- | --- |
| 1 | 通过 | `session/load` 会先回放历史，Core 读线程只以 JSONL 为准；agent 进程按进程组回收 | 无 |
| 2 | 握手 7/7；流式一轮只有 OpenCode 通过，其余 6 个没有账号或 API key | omp 命令确认可用；未登录的 agent 标为“需登录”；Linux 上 Core 的日志文件不带 ANSI 颜色码 | 验收 9、10 中 pi、omp、Devin、Grok Build、Factory、Kimi Code 6 行（TASKS T20、T43） |
| 3 | 通过，ACP crate 暴露 `session/fork` | 分叉一列改为实测：Antigravity 与 Factory 也声明了分叉 | 无 |
| 4 | 通过 | Worker 参数分会话模式和启动参数两种；只读 git 命令的语法收紧 | 无 |
| 5 | 通过，前提是 prompt 要求前台运行并给足超时 | `ely ask` 的说明写明前台运行和超时 | 无 |
| 6 | 通过 | 配置项按类别取，不按 id；换模型后刷新强度列表 | 无 |
| 7 | 列表、形变、metaball、系统栏图标通过；120 FPS 未测成：测试机都没有 ≥ 120 Hz 的实体屏，Omarchy 是虚拟显示器：120 Hz 模式下每秒 59–60 帧，原生 75 Hz 下 74–75 帧，headless 120 Hz 输出 66–77 帧 | 真形变和 metaball 桥可用；形变时内容按形变框裁切 | 验收 22（TASKS T46）。需要 ≥ 120 Hz 实体屏的 Linux 机器复测，或由你接受替代指标（帧耗时 p95 ≤ 8.33 ms，原生刷新率下持续满帧）后改标准 |
| 8 | 带 SQLite Durable Object 的 Worker 按部署按钮的命令从公开仓库子目录部署成功，`HUB_SECRET` 已声明；按钮网页流程没测，测试账号订阅了 Workers Paid | Worker 的 `tsconfig` 的 `lib` 只写 `es2022` | 部署按钮一项（TASKS T37）与验收 18 的 Cloudflare 部署一步：需要在登录了 Workers Free 账号（订阅里没有 `workers_paid`）的浏览器里点一次按钮，确认设置页提示填写 `HUB_SECRET`，且部署成功 |
| 9 | Headscale 控制面下三条标准都满足（Android 15、iOS 27.2 模拟器）；没有 Tailscale 账号，官方控制面和应用内登录没测 | 手机端构建与启动的 4 处要求，见连接一节 | 应用内登录与官方控制面（TASKS T39、T41、T42），验收 18、19 的 Tailscale 部分（TASKS T45）。需要一个 Tailscale 账号，在真机上做一次应用内登录；验收 19 另需一个不同登录名的账号作对端，验证它读不到会话数据 |
| 10 | 通过（2026-12-17，本机 Windows，第四次运行）：三个主力在新建、续接与带服务器的分叉后各调用 1 次，技能文本块的回答都恰为指定暗号；分叉不带服务器时调用不到 Core 没交的服务器。另 4 项：不切模式时 claude 与 codex 调用 MCP 工具不请求权限，agy 请求；切到 Worker 模式后三个调用 Core 交的工具都先请求权限，被只读规则拒绝；计划档下 claude 请求权限被拒（第三次运行改为请求切换模式，被拒后以 Cancelled 结束），agy 只写计划，codex 没有 `plan` 模式、不请求权限就调用；命令路径含空格时三个都能启动；codex（记为 `$技能名`）与 agy 把 `.agents/skills` 下的技能列进自己的命令列表，claude 收到的命令列表里没有 | Worker 与追问不交 MCP；没有 `plan` 模式的 agent 在计划档切到它的 Worker 会话模式；计划档拒绝切换模式请求，这样结束的一轮记为计划就绪；codex 被拒后的结束方式按版本记；`/` 写明 codex 与 agy 自己列出的技能命令属于它们 | 无 |

## 核心（Rust）

Ely Core 是每台机器上的常驻守护进程，随登录启动，与前端无关：前端退出后会话照常运行。Core 启动的 agent 进程放进同一个进程组（Windows 用 Job Object），Core 退出时整组回收。例外：Windows 上由系统单独激活的 MSIX 应用（如 Microsoft Store 版 pwsh）不进 Job Object，Core 退出后它们跑到命令自行结束。它是一个二进制 `ely`，共 7 个子命令：`ely up`（守护进程）、`ely link`（选连接方式并登录）、`ely check`（agent 自检），以及给 agent 用的 `ely ask`、`ely wait`、`ely tasks`、`ely mcp`。Core 在操作系统层面只监听 127.0.0.1。日志文件不带 ANSI 颜色码。

**Agent 接入。** 所有 agent 都通过 [ACP](https://agentclientprotocol.com/get-started/registry)（Agent Client Protocol）接入，Core 只实现一个 ACP 客户端。每个 agent 是一条声明：检测用的可执行文件名、ACP 启动命令、可选的主 agent 参数和 Worker 参数。参数有两种：会话模式和启动命令参数。会话模式先按 ACP 会话模式设置，agent 不提供该模式时改设 `mode` 类配置项。启动前按 PATH 解析可执行文件（Windows 上 `npx` 是 `npx.cmd`）。内置 10 条，用户可以再添加任何支持 ACP 的 agent。

| Agent | 检测 | ACP 启动命令 | 分叉 |
| --- | --- | --- | --- |
| Claude Code | `claude` | `npx -y @agentclientprotocol/claude-agent-acp` | 有 |
| Codex | `codex` | `npx -y @agentclientprotocol/codex-acp` | 有 |
| Antigravity | `agy` | `agy acp` | 有 |
| OpenCode | `opencode` | `opencode acp` | 有 |
| pi | `pi` | `npx -y pi-acp` | 未声明 |
| omp | `omp` | `omp --mode acp` | 有 |
| Devin | `devin` | `devin acp` | 未声明 |
| Grok Build | `grok` | `npx -y @xai-official/grok agent stdio` | 未声明 |
| Factory | `droid` | `droid exec --output-format acp-daemon` | 有 |
| Kimi Code | `kimi` | `kimi acp` | 有 |

启动命令取自 ACP registry 2026-09-07 的快照，实验 1 在 Windows、实验 2 在 Windows 与 Linux 上逐条验证过：agy 1.5.27 没有 `agy_acp_server.par`，入口是 `agy acp`；`npx` 加 `-y`，首次安装时不等确认。omp 不在 registry 里，命令来自第三方教程，实验 2 确认可用。分叉一列是实验 3 里 `initialize` 返回的声明；Claude Code、Antigravity、OpenCode 实测分叉成功，Codex 的副本回答正确。这项能力在协议里仍是草案。

未登录的 agent 在 `session/new` 或 `session/prompt` 返回 ACP 错误，原文因 agent 而异：Authentication required（有时附 `authMethods`）、omp 的 No model selected、Devin 的 Please log in to use Devin。Core 把它标为需登录并原样显示错误。agent 在 `initialize` 里声明的登录方法显示在设置页：应用内方法由 `agents.login` 在新起的 agent 进程上调 ACP `authenticate`，成功后重读模型目录；终端方法只展示命令原文（环境变量、agent 命令、方法参数），用户在终端运行。agent 300 秒不回答 `initialize` 或建会话、用户 600 秒没完成登录时，这次登录或模型目录读取报错结束，agent 进程随之结束。

**权限。** 主 agent 的权限请求按会话的权限模式处理：`auto`（默认）自动批准；`ask` 转给前端审批，断线不自动批准，停止或轮次结束时未答的记为取消，Core 重启时未答的记为拒绝；`plan` 在 agent 提供 `plan` 会话模式时切到该模式，没有时切到它的 Worker 会话模式，并按只读规则回答；两种模式都没有时只按只读规则回答，与该 agent 的 Worker 相同。依据（实验 10，只测了 codex）：codex 没有 `plan` 模式，不切模式时不请求权限就调用了 MCP 工具，切到 `read-only` 后先请求权限，被拒。计划档只让经权限请求的操作按只读规则回答，agent 不发请求的读写不受它限制（实验 10：claude 与 agy 在计划档不请求权限就在会话文件夹外写了自己的计划文件）。agent 在计划档请求切换模式（如 claude 的 Approve Plan，类别 switch_mode）时同样拒绝；claude 随后以 Cancelled 结束这一轮，Core 把这样结束的一轮记为计划就绪（实验 10）。Worker 和追问会话只批准读取、搜索和只读 git 命令，其余一律拒绝。

- 只读 git 命令的语法：`git --no-optional-locks <diff|log|show|status|blame> <词>* [-- <路径>*]`，其余一律拒绝。`--` 之前的每个词只能是该子命令白名单里的选项，或修订号、路径；`--` 之后的每个词只能是路径；log 另允许 `-<数字>`。修订号与路径只含字母数字与 `._/~^@:-`，去掉开头的 `^` 后以字母、数字、`.`、`:` 或 `_` 开头，开头的一串 `_~^@` 之后是字母或数字，去掉全部 `^` 后除第一个字符外不含 `:/`、`:.`。这些限制挡住执行命令的 shell 会改写的词（cmd 去掉 `^` 转义，`a^b` 到 git 是 `ab`，去掉后的词仍合规）：bash 与 zsh 把 `{a..b}` 展开成多个词；PowerShell 把带花括号的词转成 `-encodedCommand` 参数，把 `@变量` 换成变量的值；各 shell 把开头的 `~` 换成主目录；Git Bash 把开头的 `/`、开头一串 `_~^@` 之后的 `/`、`-X/…` 与 `a/b:/c`、`.:/x` 这类路径列表改写成 Windows 路径。以 `-` 开头的文件写成 `./-x`。白名单只收不带独立取值的选项，所以必需参数不会被前一个选项吞作取值；`-c`、`-C`、`--git-dir`、`--output`、`--no-index`、`--ext-diff`、`--textconv`、`-v` 不在白名单内。diff、log、show 在 `--` 之前必须有 `--no-ext-diff` 与 `--no-textconv`，blame 在 `--` 之前必须有 `--no-textconv`。命令取自工具调用的 `command`（字符串或数组）或 `CommandLine`（Antigravity）：数组按元素判定，字符串按空白切词后判定；`cmd` 包装一律拒绝；其他 shell 包装（shell 须是只含字母数字、`._-/\:` 与空格的路径，否则执行整段文字的 shell 会先展开它）先拆出内层命令：字符串形式的包装，内层命令须由一对引号整个包住（不加引号的多词脚本一律拒绝，bash 只把第一个词当脚本，各 shell 执行的部分不同）；数组形式 `[shell, 标志, 脚本]` 的脚本独占一个元素，不需引号，按字符串判定；拆完仍含引号、反斜杠、`|`、`>`、`<`、`;`、`&`、反引号、`$`、`(`、`)` 或换行的一律拒绝。`--no-optional-locks` 必须有，否则 git status 会回写索引，主会话的提交会撞上 `index.lock`。
- 只靠权限规则不够：有的 agent 默认模式不发权限请求就执行命令。Worker 参数先把 agent 切到会发请求或只读的模式：Claude Code 用会话模式 `default`，Codex 用会话模式 `read-only`，OpenCode 用会话模式 `plan`（`mode` 类配置项），Antigravity 用会话模式 `default` 加启动参数 `--sandbox`。agent 有可切换的会话模式而 Worker 参数没给模式时，Core 不开 Worker 会话，也不开追问。agent 自带只读沙箱时，Worker 参数同时打开它，内置与用户添加的 agent 都一样。
- agent 自带的沙箱不算独立屏障：Antigravity 在沙箱拦下写入后会申请绕过沙箱，拒绝仍靠 Worker 规则。
- 规则只检查 agent 发来的命令，不防仓库自身的配置（如 `core.fsmonitor`、hooks）。
- Core 自己自动跑的 git（每轮检查点、回退、文件树与 diff、git 区读状态）不执行仓库配置的命令：关闭 `core.fsmonitor`，置空仓库本地配置里的 filter（全局 filter 如 git-lfs 照常），diff 不用 textconv 与外部 diff。用户在 git 区点的提交与推送照常跑 hooks、凭据助手与签名。
- agent 自己从配置读到的 MCP 服务器（如项目的 `.mcp.json`）不经 Core，Core 撤不掉；它们在 Worker 与追问里的调用是否经权限请求，未测（实验 10 只测了 Core 交的服务器）。
- Codex 在 Worker 下（会话模式 `read-only`）的权限请求被拒后：codex-acp 2.13.0 整个回合以 Cancelled 结束，回答被截断（实验 4）；2.16.0 回合以 EndTurn 结束，接着回答（实验 10）。Core 把不是 EndTurn 的结束原样记为错误事件。

**自检。** `ely check <agent>` 对一个 agent 跑 6 项检查：流式输出、续接、全自动、只读探针、长命令、模型选择。前 3 项任一不过，该 agent 不可用。只读探针不过，它只能当主 agent。内置 10 个的结果随版本发布；用户添加的 agent 自检通过后才能当 Worker。

**检测与模型。** Core 启动时和设置页打开时扫描 PATH，列出已安装的 agent 及版本。用户先启用 agent，再启用它名下的模型。模型列表取自 agent 的 [ACP 会话配置项](https://agentclientprotocol.com/protocol/session-config-options)（`model` 类），强度取自 `thought_level` 类。配置项按类别取，不按 id，各家 id 不同（`effort`、`reasoning_effort`、`thought_level`）。强度的可选值随模型变，设好模型后用响应里的新列表刷新；agent 不提供列表时，用户手动添加模型 id。只有已启用的 agent 和模型会出现在选择器和工作流编辑器里。

**会话与模式。** 一个会话绑定一台机器上的一个目录，同一目录同时只允许一个运行中的会话。状态只有 4 种：运行中、等你、卡住、完成。默认是单 agent 对话：一条消息跑一轮，没有 Worker，不自动续跑。两个开关改变这一点，细节见下一节。

- Goal：持续运行到任务清单完成，随时可以开关。
- Swarm：按工作流启动角色。新建会话时勾选后，主 agent、模型与强度仍是输入区里选的，工作流只决定 Worker；已有会话在主轮次空闲且无运行或排队中的 Worker 时，随时可以开启、切换工作流或关闭，保留原主 agent、模型与上下文（忽略工作流里的 `main` 行）。

**追问。** 每次提问都用 ACP 的 `session/fork` 从主会话的当前状态分出一个副本来回答，此前的追问问答作为文本附在问题前。副本沿用 Worker 的只读权限，分出后先切到该 agent 的 Worker 会话模式。启动参数属于主会话的进程，副本用不上。agent 报告用量时，回答后显示本次消耗的 token 数。agent 没有声明分叉能力时，追问不可用。

**文件。** 4 个只读操作，范围限制在会话目录内：列目录（遵守 .gitignore：会话文件夹在 git 仓库里时只用到仓库根为止的规则，按 git 的 `core.ignorecase` 决定是否区分大小写；每次只列一个文件夹的直接子项，展开时再取下一层；列根时另带全部改动文件，改动文件排最前）、找文件（给 `@` 菜单：按查询返回最多 50 个文件与文件夹，文件名前缀、文件名包含、路径包含、按序包含依次排前，同档里改动文件在前、路径短的在前；遍历遵守 .gitignore，最多扫 100,000 个条目，扫不完时回复注明）、读文件（文本，上限 1 MB）、看 diff（相对会话开始时的提交，含未提交改动；会话文件夹里另一个 git 仓库不进 diff）。没装 git 时列目录与找文件照常可用，看 diff 回 no_git。

**MCP。** 配置存在该机器的 `~/.config/ely/mcp.json`，形状与 Claude Code 的 `mcpServers` 相同，便于粘贴：stdio 服务器写 `command`、`args`、`env`，http 与 sse 服务器写 `type`、`url`、`headers`；值里的 `${变量}` 取 Core 进程的环境变量（桌面应用拉起的 Core 读不到 shell 配置文件里设的变量）；每个服务器可单独停用。Core 在主会话的 `session/new` 与 `session/load` 时把启用的服务器交给 agent，不交给 Worker 与追问（`session/fork`）：实验 10 里三个主力在 Worker 会话模式下（追问也切到这个模式）调用 Core 交的 MCP 工具都先请求权限，类别 other 或 execute，只读规则全部拒绝，交了也用不了；agent 自带的 MCP 服务器见「权限」；http 与 sse 只交给在 `initialize` 声明支持的 agent。缺变量或 agent 不支持的服务器不交，日志记原因，设置页标出。设置页可检查一个服务器：启动或连上它，做 MCP 握手并列出工具，失败时原样显示错误。前端读到的配置里，`env` 与 `headers` 的字面值换成掩码（`${变量}` 原样），保存时掩码保留原值，密钥不离开这台机器；只有该服务器其余字段（`command`、`args`、`url`、`type` 与 `env`、`headers` 的非掩码项）都没改时才保留，否则保存与检查被拒，要求重填密钥。配置里 Ely 不认识的字段原样保留并写回，不掩码（文件只本机可读），也不妨碍开会话。

**Ely 的 MCP 服务器。** `ely mcp` 是给 agent 用的 stdio MCP 服务器，Core 只把它交给主会话（命令是 Core 自身的路径加 `mcp`，环境变量 `ELY_SESSION` 是会话 id），Worker 与追问不带。工具 4 个：`automation_create`、`automation_list`、`automation_delete` 经本机回环调 Core（凭 `core.json` 的令牌），只管该会话所在文件夹的自动化；自动化开的会话调用 `automation_create` 时 Core 拒绝，防止自我复制；最近一轮用户提示词来自远程连接（见「连接」的远程设备）时 `automation_create` 与 `automation_delete` 同样拒绝；`use_skill` 按名字返回技能正文与技能文件夹路径，工具说明里列出已启用技能的名字与说明。

**技能。** 一个技能是一个文件夹，里面的 `SKILL.md` 以 YAML 头的 `name` 与 `description` 开头。每个 agent 读它自己的技能目录：Claude Code 是 `.claude/skills`，其余 agent 是 `.agents/skills`；Core 按会话的 agent 读两处：`~/<目录>/<名>/SKILL.md` 与会话文件夹的 `<目录>/<名>/SKILL.md`，同名时会话文件夹的优先。目录按 agent 区分是 agent 自己的约定，不是 ACP 能力，所以按 agent 判定。停用的名字按目录分别存在 `~/.config/ely/skills.json`，只影响 Ely 的 `/` 菜单与 `use_skill`，不影响 agent 原生加载这些技能。消息带技能附件时，Core 把 SKILL.md 正文（≤ 64 KiB）与技能文件夹路径作为一个文本块发给 agent；线程里只记技能名。

**自动化。** 一个自动化记名称、提示词、文件夹、agent、模型、强度、权限模式、是否开 Goal、规则、开关与创建者（人或某个会话），存在该机器的 `~/.config/ely/automations.json`。规则 3 种：一次（某个时刻，年份 1971–9997）、每隔 N 分钟（5 ≤ N ≤ 525600，即至多一年）、每天某时（可选只在星期几），按这台机器的本地时区计算；夏令时跳过的时刻按跳过前的偏移换算（如 02:30 记为 03:30，同 RFC 5545），重复的时刻只跑第一次。到点时 Core 在该文件夹开一个新会话，以提示词为首条消息，会话记下自动化 id。文件夹里已有运行中的会话时，这次运行等到文件夹空闲再开始；Core 没运行或文件夹忙时错过的多次合成一次。文件夹被运行占着时，新建或发送报文件夹忙的提示写明是哪个自动化，并能打开该运行。一次性自动化在会话建成后关闭，等文件夹空闲期间不关闭。开会话失败（agent 停用、文件夹不存在等）时原因记在自动化上，前端显示，这次不再自动重试。运行会话的一轮结束后若不再续发（无排队消息、Goal 不续），Core 结束它的 agent 进程，人再发消息时按续接重开。每个自动化保留最近 20 次运行；更早的运行会话里，已结束、未置顶、已读且用户没有在其中发过消息的连同检查点删除，其余保留。运行卡在审批时照常进入「需要处理」，其间到点的运行等文件夹空闲、合成一次。人可以随时立即运行一次。主 agent 经 `automation_create` 创建的自动化，文件夹、agent、模型、强度与权限模式沿用它的会话，不需要人确认。

**存储。** 每条线程一个只追加的 JSONL 文件，每个事件带递增序号，不用数据库。续接时 `session/load` 会先回放历史，回放内容不写入线程，读线程只以 JSONL 为准。事件有 11 种：用户消息（附件只记元数据）、agent 文本、思考、非文本内容（图片、音频、资源，只记类型和地址）、工具调用、计划、本轮 token 用量、咨询、状态变化、错误、权限请求（请求与结果同 id，各一条）。agent 的斜杠命令列表和上下文用量（含 agent 报的累计花费）存在会话信息里，不进线程；斜杠命令按 agent 给出的顺序最多留 256 KiB，超出部分丢弃并记日志；一个会话的信息超过 1 MiB 时不保存，报错；自动化运行出的会话在会话信息里记下自动化 id。

**协议。** 前端和 Core 之间是 JSON over WebSocket，带版本号。类型在 Rust 里定义一次，TypeScript 类型由它生成。共 39 个请求和 3 个推送。

- 会话 13 个：`sessions.list`、`session.create`、`session.send`、`session.stop`、`session.delete`、`session.goal`、`session.config`、`session.swarm`、`session.permit`、`session.rewind`、`session.queue`、`session.update`、`dirs.list`。`sessions.list` 按约 1 MiB 分页（带上一页最后一个会话 id，回复注明是否还有），前端连续取完，会话再多也不超出帧上限。`session.update` 改名、置顶、归档或标为已读到主线程某个序号；会话信息记下最后一次轮次结束的序号，高于已读序号即未读。轮次结束时记下需要处理的原因：卡住为失败；Goal 完成或正常结束且队列空为完成（计划模式下为计划就绪）；停止后队列非空、或 agent 未正常结束为等你输入（计划档里拒绝切换模式请求后以 Cancelled 结束的一轮除外，按上文「权限」记为计划就绪）；新一轮开始时清除，读到轮次结束时清除「完成」。待审批与工作中直接看待审批请求与状态。运行中发出的消息进入会话的队列（存在会话信息里，停止和重启后保留），当前轮结束后按顺序合成一轮发出；停止的那一轮结束时只发出停止之后送来或要求立即发送的消息，其余留在队列里。`session.queue` 编辑、移动、取消或立即发送一条排队消息：立即发送在空闲时直接开一轮，运行中先停止当前轮（ACP 没有中途插话）。`session.rewind` 把会话目录的文件恢复到某一轮开始前的检查点（不带轮号时撤销上一次回退），agent 的上下文不回退；运行中拒绝，另一个会话正在包含本会话文件夹或在其内的文件夹里运行时也拒绝（文件夹忙），回退前先记下当前文件以便撤销，下一轮提示词告诉 agent 文件已回退。每轮开始前的检查点（性能先量出数字再改：确实慢才改成每会话常驻的私有索引，用前清遗留锁、损坏时重建、回退与检查点不并发使用同一索引，改后重跑全部回退测试；量不出问题不改）。`session.goal` 随时开关或替换 Goal，并可设轮数上限与 token 预算（从开启或替换时计数，到达后 Goal 不再续跑或重试，转为卡住）；`session.config` 在同 agent 内切换模型、思考强度与权限模式（`auto` 自动批准、`ask` 转发审批、`plan` 按上文「权限」）；`session.permit` 用 agent 给出的选项回答一条待审批请求；`session.swarm` 在空闲时开启、切换或关闭 Swarm。`session.create` 与 `session.send` 可带附件：图片以 base64 传入（png、jpeg、gif、webp，解码后 ≤ 5 MiB），Core 存到会话目录 `attachments/` 下，发给 agent 时作为图片块；会话目录内的文件按相对路径引用，发给 agent 时作为 `file://` 资源链接；技能按名字引用，发给 agent 时按上文「技能」展开。agent 未声明图片能力时这一轮以错误结束。`dirs.list` 列出一个文件夹下的子文件夹，供新建会话时选文件夹：缺省是用户主目录，Windows 上空路径列出各盘；只列文件夹名，不读文件。
- 内容 7 个：`thread.read`、`followup.ask`（可带同 agent 已启用的模型与强度）、`files.tree`、`files.find`、`files.read`、`files.diff`、`session.git`。`files.tree` 带可选 `path` 时只列该文件夹的直接子项，缺省列根并另带全部改动文件；`files.find` 带查询，按上文「文件」的排序给 `@` 菜单最多 50 个文件与文件夹。`session.git` 读会话目录所在分支、上游、待推送提交数、目录下未提交文件数与分支的 PR（`gh pr list --head <上游分支名>`，开放的优先），或在目录下提交（只暂存并提交会话目录内的改动，不含 Core 数据目录）、推送（按当时检出的分支名推到它的远端上游；没有远端上游或跟踪的是本地分支时推到 `origin` 并设上游）、建 PR（`gh pr create`，须已推送且无待推送提交）；上游分支名与本地分支不同时（如 `checkout -b feature origin/main`）推到 `origin/<本地分支名>` 并改设上游，git 区推送前显示目标分支名；提交、推送、建 PR 在会话运行中拒绝，另一个会话正在包含本会话文件夹或在其内的文件夹里运行时也拒绝，同一会话的 `session.git` 依次执行；git 或 gh 失败时原样报错，gh 读不到 PR 时只报这一项；命令成功但随后读不到状态时回复空，前端再读一次。读到的 PR 记在会话信息里，侧栏行显示编号与状态。`files.diff` 带轮号时给出这一轮的改动：从这一轮的检查点到下一轮的检查点，最后一轮到当前文件。
- 自动化 4 个：`automations.list`（带每个自动化的下次运行时刻与上次错误）、`automations.save`（新建或修改，含开关）、`automations.delete`（已有的运行会话保留，回到文件夹分组）、`automations.run`（立即运行一次）。
- 设置 15 个：`agents.list`、`agents.update`、`agents.login`、`workflows.list`、`workflows.save`、`workflows.delete`、`mcp.list`、`mcp.save`、`mcp.check`、`skills.list`、`skills.update`、`update.check`、`link.get`、`link.set`、`link.deploy`。`mcp.list` 带每个服务器的问题（缺哪个变量）；`mcp.save` 整份替换配置；`mcp.check` 检查一个服务器并返回工具名。`skills.list` 带 agent，列该 agent 目录下的技能：带文件夹时列用户技能与该文件夹的技能，不带时另列有会话的各文件夹的技能；`skills.update` 按 agent 目录与名字启用或停用。`update.check` 向 GitHub Releases 查最新发布，返回 Core 当前版本、最新版本、发布页地址与是否更新，不下载不安装。`link.get`、`link.set` 选连接方式和发起登录；`link.deploy` 在本机用 wrangler 登录 Cloudflare、部署 hub 并配对（见「连接」）。
- 远程连接（经 hub 或 tailnet）不能调用：`agents.update`、`agents.login`、`workflows.save`、`workflows.delete`、`mcp.save`、`mcp.check`、`automations.save`、`automations.delete`、`link.get`、`link.set`、`link.deploy`，回 forbidden（见「连接」的远程设备）。
- 推送 3 个：`session`（会话状态和进度变化）、`event`（线程新增事件，只推前端当前打开的线程）、`automations`（自动化列表变化，含 agent 新建的）。

## 工作流（Swarm 与 Goal）

Swarm 决定有哪些角色，Goal 决定是否持续运行。两者可以单独用，也可以一起用。

**工作流。** 一个工作流是一个文件：头部每行一个 Worker 角色，依次是角色名、agent、模型、强度；正文是给主 agent 的 prompt。主 agent 不写在工作流里，由输入区选的 agent、模型与强度决定；旧文件里的 `main` 行只供只带工作流建会话的旧客户端使用，设置里不显示，保存时去掉。文件放在该机器的 `~/.config/ely/workflows/`，可以在设置里编辑，也可以直接改文件。其中一个被标为默认，勾选 Swarm 时默认用它。内置工作流是现行 prompt 的 ely 版，可以原地编辑（不能改名或删除），也可以复制后修改。

```text
---
advisor: claude fable medium
reviewer: codex gpt-6.2-sol high
writer: agy gemini-4-neon medium
---
规则：……
```

**角色。** 主 agent 是唯一能改文件的角色（线程名 `main`）。工作流里的都是只读 Worker，名字自定（不能叫 `main`），每个工作流最多 8 个，同时运行的最多 3 个。角色没有独立的 prompt，由主 agent 的消息指挥。每个 Worker 一条常驻线程，后续咨询沿用同一线程。

**ely ask。** 主 agent 在自己的 shell 里执行 `ely ask <角色>`，消息从标准输入传入。命令阻塞到该 Worker 这一轮结束，把回复打到标准输出。

- 最长阻塞 480 秒。超时就输出 `PENDING <票据>` 并退出，agent 用 `ely wait <票据>` 接着等。
- Worker 出错时命令以非零码退出并输出错误，不吞错。
- 同一角色的请求排队执行，不同角色可以并行。
- 命令按当前工作目录向上查找所属会话，不依赖环境变量。Worker 的权限规则不放行 `ely`，所以 Worker 不能再咨询别人。
- Worker 的回复只作为命令输出返回，从不作为新消息插入主 agent。
- 内置工作流给主 agent 的说明写明：`ely ask` 在前台运行，工具超时设为 600000 ms。不写时 Claude Code 会把命令放到后台、提前结束回合。命令写法要能在 Windows PowerShell 5.1 的受限语言模式下运行（Codex 的 Windows 沙箱）。给 Worker 的只读 git 命令原样写出必需参数：`--no-optional-locks` 写在 `git` 与子命令之间；diff、log、show 紧跟子命令写 `--no-ext-diff --no-textconv`，blame 紧跟子命令写 `--no-textconv`，status 只需 `--no-optional-locks`。

**Goal。** 打开后，Core 在下一条消息后附一段固定说明：把工作拆成可勾选的清单文件，执行 `ely tasks <路径>` 登记，逐条完成并勾选，做不了的标 `[!]`。内置工作流把清单放在 PRD 同目录的 TASKS.md。

- 每轮结束后统计登记文件里的 `[ ]`、`[x]`、`[!]`。没有 `[ ]` 就标记完成，否则自动发送“继续”。
- 进度的定义：`[x]` 加 `[!]` 的数量增加，或 git HEAD 变了。连续 3 轮没有进度，标记卡住并停止续跑。清单一直没有登记也算没有进度。
- agent 异常退出时按 1、5、15 分钟各重试一次，仍失败就标记卡住。重试时消息前附一句说明：上一次可能已部分执行，先看现状再继续，不要重复已完成的操作。
- 错误原文表明额度或频率限制时不计入这 3 次：按原文里的重置时刻等待，读不出时每 30 分钟试一次，最长 24 小时后标记卡住。等待期间会话显示等待重试与预计时刻，排队的消息不发出；Core 重启后接着等。
- 用户按停止后状态为等你，用户再发消息才继续。运行中发来的消息排队，本轮结束时送达。
- Core 重启后，开着 Goal 的运行中会话自动续跑，其他运行中的会话标为等你。

## 前端（NSH）

前端是一个 NSH 应用，用 TSX 加 ELY-NSH 组件库写，只有一处原生扩展，即手机端内嵌 Tailscale 节点的 Rust 封装，同一套代码出 5 个平台。对话流用 NSH 的虚拟列表，按页加载，每页 200 个事件。

**首次启动。** 桌面端自动连上本机 Core，直接进主界面；还没有任何会话时，主栏的对话区是引导卡：分 3 步，列出新会话所在机器上已安装 agent 的状态（已就绪、未启用、需登录、自检中），一键打开设置的 Agent 页；提示在输入卡片里选文件夹（选好后显示文件夹名）；提示写第一条消息并发送。手机端先选连接方式：Cloudflare 填 hub 地址和配对码，Tailscale 在应用内登录。

**系统栏。** 桌面端关闭窗口后应用留在系统栏。Linux 上 NSH 把 SVG 图标当作模板，按系统深浅色涂黑或涂白，不看状态栏自身的颜色；Omarchy 的状态栏是 Quickshell，图标进右侧抽屉。图标反映是否有会话在运行或卡住，点击打开主窗口，菜单只有打开和退出两项。退出前端不影响 Core。

**主界面。** 常驻区域只有 2 个：侧栏和主栏，外加 1 个默认收起的右侧停靠面板。布局与常见的 agent 桌面应用一致（如 T3 Code、Lody）。

| 区域 | 内容 |
| --- | --- |
| 侧栏（左） | 自上而下：新会话行、自动化行（打开自动化页；有未读的运行时带圆点）、搜索行、「需要处理」区（待审批、等你输入、失败、计划就绪的会话）、按文件夹分组的会话、默认收起的归档区、底部设置行。会话行行尾按优先级显示状态（待审批、等你输入、工作中、失败、计划就绪、已完成），有未读回复时带圆点（标题只在选中时加粗）；置顶的会话排在所在文件夹最前；分支有 PR 时行尾显示 PR 编号。右键（手机长按）菜单：置顶、改名（行内输入）、归档、删除（仅桌面）。会话按目录归到文件夹下，仍存在的自动化运行出的会话不进文件夹分组（在自动化页与「需要处理」区）；文件夹行显示文件夹名，点击折叠或展开，悬停时行尾出现＋，在这个文件夹新建会话。会话行显示状态点、标题（首轮结束后由 agent 概括，agent 不能分叉或生成失败时是首条消息前 30 字；改过名后不再自动改），行尾开着 Goal 时显示进度（如 12/40 · 2 \[!\]），否则显示最近活动的相对时间。选中的会话下列出它的 Worker，只有 Swarm 会话有。文件夹和会话都按最近活动排序。连了多台机器时按机器分段，段首是机器名。搜索按标题过滤会话 |
| 主栏（右） | 顶部是路径式标题：文件夹名 / 会话标题，行尾是面板开关；主栏始终显示主线程，Worker 线程在面板的 Worker 页签打开。中间是居中的对话流，底部是同宽的输入卡片：多行输入框，下方一行依次是机器与文件夹（只在新建会话时）、agent 与模型选择器、Goal、Swarm，最右是发送键。新建会话勾选 Swarm 后，agent 与模型选择器旁并列显示工作流下拉，默认选中默认工作流，主 agent 仍由该选择器决定；已有会话开启 Swarm 时保留主模型与强度选择器，并列显示工作流下拉与 Swarm 开关。运行中时发送键旁出现停止键。Worker 线程只读，没有输入卡片。窗口窄到主栏放不下 400 加面板 240 时，面板盖在主栏右侧 |
| 停靠面板 | 主栏右侧，与主栏同高，页头开关开合，打开时淡入并带小位移。4 个页签：本轮改动、文件、Worker、追问；默认本轮改动。本轮改动页底部是 git 区：分支、未提交与待推送数、提交说明与提交、推送、建 PR（标题默认取会话标题）、PR 编号与状态（点开浏览器）。左缘拖动或方向键调宽，240 到主栏所在行宽的一半，并给主栏留 400。Esc 关闭。选中 Worker 时自动打开 Worker 页签 |

&#91;embedded content: 线框图 · 桌面主界面，停靠面板收起与展开\]

**对话流里的 4 种块。** 用户消息；agent 文本，按 Markdown 渲染；工具调用，折叠成一行（编辑显示增删行数，命令显示退出码与耗时），点开看输入和输出（终端输出按文本显示）；咨询，一行显示角色和耗时，点击跳到对应的 Worker 线程。会话卡住时，流的末尾显示原因和一个“继续”按钮。

**新建会话。** 从侧栏的新会话行或文件夹行的＋进入，主栏是空的对话流和输入卡片。3 个字段：机器、文件夹、首条消息。机器和文件夹是输入卡片下方的按钮，机器按钮只在连了多台机器时出现。文件夹默认取选中会话的文件夹，没有就取这台机器最近用过的文件夹；从文件夹行的＋进入时取那个文件夹；都没有时按钮是“选择文件夹”，选定前不能发送。点文件夹按钮，菜单在原位展开：这台机器用过的文件夹，末项是“选择文件夹…”。选它时菜单原地变成文件夹浏览器：标题是当前文件夹，返回键回上一级，点子文件夹进入，“打开”选定当前文件夹。浏览器的内容由那台机器的 Core 提供，远端机器的文件夹同样能选。不手输路径。agent 和两个开关在输入卡片里选。

**输入区。** 4 条规则：

- `@` 在光标处触发（行首或空白之后，句中也可以）：按输入向 Core 查会话文件夹，列出最多 8 个文件与文件夹，命中的字符高亮，查询中保留上一次的结果，不闪加载状态。选中后在原位写入 `@路径`；发送时仍在文字里、由菜单写入的文件路径作为文件引用，文件夹只作文字。
- `/` 在消息开头触发：先列 agent 的斜杠命令，再列会话 agent 目录下已启用的技能；菜单没有匹配项时 Enter 照常发送，`@` 菜单同样（codex 与 agy 自己把 `.agents/skills` 下的技能列进它们的命令列表，codex 记为 `$技能名`，实验 10；这些命令属于 agent，Ely 停用技能不影响它们）。新会话没有命令列表时，用同一 agent 在同一文件夹最近一个会话的命令，没有就用该 agent 最近一个会话的。命令显示参数提示，选中写入 `/命令 `；技能选中后成为附件，`/` 文字清掉。
- 草稿按机器与会话存在本机，重启或更新后恢复，发送后清空。
- 桌面端 Enter 发送、Shift+Enter 换行；快捷键页可改为 Ctrl+Enter（macOS 为 ⌘+Enter）发送、Enter 换行。输入区、追问与排队消息的编辑一致。

**自动化页。** 侧栏的自动化行打开它，主栏标题是「自动化」，行尾是新建键。页首是组件库的周视图（WeekView）：本周每次计划运行落在对应日与时刻。下面每个自动化一行：名称、规则（如「工作日 09:00」）、文件夹、下次运行的倒计时（组件库 Countdown）、开关、通知静音（存本机，静音的自动化的运行不发桌面通知）；调度因写不进 `automations.json` 停下时页首显示原因；agent 建的行首带标记，上次出错的带错误标记。点一行在原位展开编辑：名称、提示词、文件夹、agent 与模型、权限、Goal、规则；立即运行、删除。展开的行下方按时间列出它的运行：时刻、会话标题、状态，未读的带圆点；点开在主栏打开该会话，路径式标题是「自动化 / 会话标题」，侧栏高亮停在自动化行。手机上自动化页是第二级页面。

**设置。** 从侧栏底部的设置行进入：侧栏换成设置目录，顶部是返回键和“设置”，下面是 7 页（桌面端 8 页，多一页快捷键）；主栏显示所选的页。返回键或 Esc 回到会话。Agent、工作流、MCP、技能四页针对所选机器，内容存在那台机器上。

- 连接：二选一。桌面端配置本机 Core，手机端配置手机自己；Cloudflare 填 hub 地址和配对码，桌面端另有部署键（一键部署自己的 hub 并配对本机，之后显示 hub 地址与手机配对码）；Tailscale 点登录。
- Agent：检测到的 agent 及版本，逐个启用；每个 agent 下的模型，逐个启用或手动添加；添加自定义 ACP agent。
- 工作流：列表；编辑名称、角色表和 prompt；复制、删除、设为默认。
- MCP：服务器列表，每行名称、命令或地址、开关与检查结果（工具数或错误）；新建或编辑时填名称和一段 JSON（一个服务器；粘贴整段 `mcpServers` 时全部加入）；删除。
- 技能：顶部每个已启用 agent 一个标签，标签下按来源分组（用户目录、各文件夹）列该 agent 目录的技能，每行名称、说明与开关。
- 外观：ELY-NSH 的配色，在 Omarchy 上跟随系统主题；桌面端另有桌面通知开关（默认开）：出现新的审批请求，或一轮结束且需要处理（等你输入、失败、计划就绪、完成）时发系统通知，窗口在前台且正看该会话时不发，点通知打开该会话。外观页另有版本卡片（iOS 没有）：打开时查一次最新版本，可手动再查。Windows 与 macOS 按签名的更新清单（`latest.json`）下载并校验，本机没有运行中的会话时可「重启并更新」，有则只能「退出时安装」；Android 打开同版本 APK 的下载链接；Linux 经本机 Core 的 `update.check` 查，在浏览器打开发布页。更新后新应用发现本机 Core 是旧安装留下的旧版本时，等 Core 上没有运行中的会话和 Worker 再经 `POST /api/quit` 换成新 Core（Core 忙时回 409 拒绝）。
- 语言：中文、英文。
- 快捷键（桌面端）：首行是发送键（Enter 或 Ctrl/⌘+Enter）；其下每条命令一行，点按键框后按新组合键改绑（Esc 取消，Backspace 清除，须带修饰键或为 F1–F24，系统保留的拒绝，已被占用的从原命令移过来），可恢复默认；表存本机。

**命令面板。** 桌面端 Ctrl/⌘+K 打开：输入过滤、方向键选择、回车执行；列出当前可执行的命令：新会话、自动化、搜索、设置、停靠面板开合与 4 个标签、停止、继续、改名、置顶、归档、删除和各设置页，右侧显示快捷键。

**审批与 git 区。** 审批卡可用键盘操作：方向键选择、Enter 确认、Esc 拒绝。git 区的提交说明与 PR 表单按会话保留，切换会话后回来还在。停止失败时在输入区报出原因。编辑排队消息时这一轮结束，改过的内容保留。追问面板有与输入区同样的模型与强度选择器。

**手机。** 手机输入框里的长文可滚动，光标跟随。手机前端是远程连接，不显示远程不能做的操作（见「连接」的远程设备）。侧栏和主栏变成两级导航，设置目录和设置页同样两级，停靠面板变成底部抽屉，4 个页签与桌面一致；Worker 页没有抽屉。

&#91;embedded content: 线框图 · 手机：会话列表、对话流、底部抽屉\]

**动效。** 不做跨区域飞行与形变：会话行的标题不飞进对话标题，面板开关不形变成面板，设置标题不移位。状态切换只用透明度、≤ 8 px 位移与 0.98–1 缩放，桌面 120–200 ms、手机 200–280 ms（先淡出再淡入的互换按每段计），曲线 (.2,0,0,1)，无过冲；同一位置的新旧内容不同时可见，离开的行立即移除：新对话的标题行、设置两栏、选择器菜单、面板、手机两级页面与抽屉页签都原位淡入并带小位移；手势仍 1:1 跟手，松手不回弹过冲。侧栏换选中时，高亮条在同一列表内纵向滑到新行，不拉伸，设置目录同样。文件夹菜单和浏览器是同一个面板，进出子文件夹时新内容从所在一侧淡入。减弱动效时只淡入淡出。运行中用呼吸点（侧栏）与文字微光（进行中的工具行）表示，不用转圈。

**视觉。** 全部用 ELY-NSH 组件，组件本身不用玻璃材质。桌面端窗口背景默认模糊（Windows Mica、macOS 窗口材质、Linux 合成器模糊），不透明度 68%，可在外观设置里关闭或调整；手机端不透明。整个应用用到的组件不超过 20 个（0.1.4 加入组件库的 WeekView 与 Countdown 后为 17 个，两者在钉住的组件库提交里）。另有三条硬规则，线框图按它们画：

1. 不用大框套小框，不用嵌套卡片和多余的分割线。
2. 不出现标语、副标题、次级标签和解释性描述文字。
3. 用排版对齐和间距区分内容层级，不靠文字解释界面。

2026-12-20 用户补充的规则：整体参考苹果官网的极简；90% 面积用黑白灰中性色，10% 用单一强调色标出核心操作与关键数据；不用纯黑（`#000`）、渐变、高饱和与霓虹色、复杂阴影；强调色填充上的文字与图标为白色；标题加粗加深，正文变细变浅；间距与内边距是常规页面的 1.5 倍（控件高度、侧栏 220–420 宽度、36pt 顶栏与手机 320 px 宽的约束不变）；次要操作平时隐藏，悬停、聚焦或开始操作该区域时显示；桌面端自绘的多级菜单有开启延时、关闭延时与安全三角区（从父菜单移向子菜单时，以指针与子菜单上下边缘端点连成的三角形内保持子菜单打开），只在实际有自绘子菜单处做，桌面右键菜单是原生 `Menu.popup`，由系统处理；以真实窗口的画面验收对齐、换行、留白与遮挡。

**连接状态。** 断线后自动重连，按事件序号补齐。机器离线时它的会话变灰，不可操作。Core 没有运行时，桌面端提示启动方法。Tailscale 登录过期时提示重新登录。

## 连接（二选一）

桌面前端只连本机的 Core：走回环地址，凭 Core 写在用户目录下的本机令牌认证，不需要配置。其他机器由本机 Core 代为连接，它对前端提供机器目录和隧道两个接口，形状与 hub 相同。手机前端直接接入远程通道。远程通道有下面两种，所有机器和手机选同一种。

| 项目 | Cloudflare | Tailscale |
| --- | --- | --- |
| hub | 你自己免费账号上的一个 Worker | 无，节点之间直连 |
| 部署 | 桌面连接页点部署（浏览器登录 Cloudflare 后自动部署并配对本机），或点仓库里的部署按钮并填 `HUB_SECRET` | 无 |
| 设备前提 | 无 | 无，不需要安装 Tailscale 应用 |
| 机器接入 | 桌面设置里填 hub 地址和配对码，或 `ely link cloudflare <地址> <配对码>` | 桌面设置里点登录，或 `ely link tailscale` 后打开它打印的链接 |
| 手机接入 | 填 hub 地址和配对码 | 在应用内登录 Tailscale |
| 认证 | 机器令牌和设备令牌 | Tailscale 身份，只放行同一登录名 |
| 发现其他机器 | hub 的目录 | 节点的设备列表 |

**hub。** hub 只做三件事：配对、机器目录、按机器 id 转发 WebSocket 帧。它不解析也不保存对话内容。机器令牌和设备令牌都能取目录和开隧道。接口共 5 个：配对页 `/`、`POST /api/pair`、`GET /api/machines`、机器上行 `/api/uplink`、隧道 `/api/m/<机器 id>`。

**配对。** 配对页生成一次性配对码，8 位，10 分钟有效。机器和设备用配对码换取各自的令牌，hub 只存令牌的哈希。配对页列出全部机器和设备，可逐个吊销。配对页凭 `HUB_SECRET` 进入。

**Cloudflare。** Worker 用 TypeScript 写（`tsconfig` 的 `lib` 只写 `es2022`，避免与 Workers 类型冲突），放在自包含的子目录里，这是[部署按钮](https://developers.cloudflare.com/workers/platform/deploy-buttons/)对仓库的要求，按钮还要求仓库公开。一个 SQLite 后端的 Durable Object 持有全部连接，使用 WebSocket 休眠接口。[免费额度](https://developers.cloudflare.com/durable-objects/platform/pricing)是每天 100,000 次请求和 13,000 GB-s 时长，收到的 WebSocket 消息每 20 条计 1 次请求。为此机器把事件合并成每条线程每秒最多 4 帧，并且只上行有前端正在看的线程。

**一键部署。** 桌面连接页的部署键调本机 Core 的 `link.deploy`：Core 把编进 `ely` 的 hub 源码与 `wrangler.jsonc`（`include_str!`）写到 `<数据目录>/hub/`，用钉住版本的 wrangler（`npx -y wrangler@<版本>`，不弹终端窗口）先登录（打开浏览器，等待可取消），再部署；已有 `HUB_SECRET` 时复用，没有才生成并写入 Worker 的 secret；从 wrangler 的输出取 hub 地址，凭 secret 取配对码配对本机，再取一个配对码给手机，连接页显示 hub 地址与它。wrangler 在非交互下的提问（多账号、首次注册 workers.dev 子域）与没有 `npx` 时，原样报错。再部署一次不换 secret，已配对的设备不受影响。

**远程设备。** 经 hub 或 tailnet 连进来的设备与本机用户一样能让 agent 跑命令（发提示词并自己批准），分级不是沙箱。分级只保证 Ely 自己的持久配置不被远程改：协议一节列出的设置与自动化写操作只接受本机回环连接；提示词来自远程连接的一轮里（之后的 Goal 续发轮同样），agent 经 `automation_create` 建、经 `automation_delete` 删自动化被拒，所以吊销设备后不会留下它建的定时运行。远程照常能用 `auto` 权限、回退、git 区与立即运行已有自动化。

**Tailscale。** 节点内嵌在 Ely 里，登录在 Ely 里完成，机器和手机都不需要安装 Tailscale 应用。

- Core：随 `ely` 分发一个 Go 写的助手进程，基于官方的 tsnet，由 Core 启动和监管。它以 `ely-<主机名>` 加入 tailnet，在用户态接收连接，把连接连同对端的登录名交给 Core 的回环端口。Core 只放行与本节点同一登录名的对端。
- 机器登录：桌面前端在设置里点登录，本机 Core 返回授权链接，前端在浏览器里打开。没有界面的机器执行 `ely link tailscale`，打开它打印的链接。节点状态存在 Core 的数据目录，之后自动上线。
- 桌面前端：不内嵌节点，仍只连本机 Core。
- 手机前端：用官方的 [libtailscale](https://github.com/tailscale/libtailscale) 在应用进程内内嵌节点，在应用内打开授权页登录。Rust 扩展经节点拨到各台机器，在本机回环上开转发端口给 TSX 的 WebSocket 用。应用从后台回来时重建转发端口。实验 9 确定的构建与启动要求：
  - iOS 用 `c-archive` 静态链接。Android 不支持 `c-archive`，用 `c-shared`，`.so` 打进 AAR，经 Rust 扩展的 `android.libraries` 带入 APK；AAR 要带齐 arm64-v8a、armeabi-v7a、x86_64 三个 ABI，每个约 41–43 MB（未裁剪）。
  - Android 15 不许应用绑定 NETLINK_ROUTE，libtailscale 要空导入 `tailscale.com/feature/androidbin`。
  - Go 在库加载时复制环境变量，早于 NSH 设置 `HOME`；Android 上 Rust 扩展在启动节点前经一个导出函数把 `TS_LOGS_DIR` 设到应用数据目录，否则节点崩溃。
  - Rust 扩展依赖 crates.io 上的 `nsh-core`（与 NSH 同版本），用 git 依赖会编译失败；NSH 0.9.0 要求 rustc ≥ 1.97。
- 发现：从节点的设备列表里筛出同一登录名下、名字以 `ely-` 开头的在线设备，不需要填任何地址。

两个已发布的产品这样做：[Rex for iOS 0.1.3](https://releases.sh/superlogical.md) 在手机端内嵌 Tailscale，[Supaterm](https://github.com/supabitapp/supaterm/pull/812) 在主机端用 tsnet 助手进程。

## 验收

共 75 条，每条都能用一次操作或一个自动化测试判定。

**Core 与模式**

1. 关闭前端后会话继续运行；重新打开前端能看到期间产生的全部事件。桌面端关窗后系统栏图标仍在。
2. 不勾任何开关时，一条消息只跑一轮，没有 Worker 线程，结束后状态为等你。
3. 只勾 Goal，给一个含 5 个步骤的任务：agent 登记清单并无人值守跑完，清单里没有 `[ ]`，状态变为完成。
4. 只勾 Swarm：会话按默认工作流建出全部角色。把另一个工作流设为默认后新建会话，角色随之改变。
5. 同时勾 Goal 和 Swarm，用内置工作流和一份含 5 个任务的示例 PRD：无人值守跑完，每条任务有对应提交。
6. 把主 agent 换成每轮都不改文件的测试桩并打开 Goal：第 3 轮结束后状态变为卡住，不再续跑。
7. Goal 会话运行中杀掉 Core 再启动：会话自动续跑，各线程事件序号连续，无重复。

**Agent**

8. 在装有全部 10 个 CLI 的机器上，设置页列出 10 个 agent 及版本。禁用一个 agent 或模型后，它不再出现在选择器和工作流编辑器里。
9. 10 个内置 agent 各跑一次 `ely check`，结果与随版本发布的支持表一致；三个主力 6 项全过。
10. 让只读 Worker 执行 `touch probe.txt`，文件不存在。对每个可作 Worker 的 agent 各测一次。
11. 添加一个自定义 ACP agent：自检通过前不能选作 Worker，通过后可以。

**工作流**

12. 在设置里新建工作流，加一个自定义角色 tester，设为默认。新建 Swarm 会话后，侧栏的会话下出现 tester，主 agent 用 `ely ask tester` 得到回复。
13. Swarm 会话全程中，主线程里的用户消息数等于人工发送数加自动“继续”数，Worker 的回复没有作为消息出现在主线程。
14. 把 reviewer 换成 12 分钟才回复的测试桩：主 agent 经 `PENDING` 和 `ely wait` 取到回复，没有重发，没有跳过。

**追问与文件**

15. 主会话运行中发起追问并得到回答；期间主会话没有中断，主线程没有因追问新增事件。
16. 面板文件页里改动文件排在最前；请求会话目录之外的路径被拒绝。

**连接**

17. 桌面前端在没有做任何连接配置时连上本机 Core，并通过第 2 条。
18. 两种方式各做一遍：2 台机器加 1 部手机，手机和其中一台机器的桌面前端都能看到两台机器的会话，并能发消息和停止。Tailscale 方式下机器和手机都没有安装 Tailscale 应用，也不填任何地址。
19. 未配对的设备、被吊销的设备、tailnet 里其他登录名的用户、不带本机令牌的回环连接，都读不到会话数据。设备被吊销后 5 秒内断开。
20. Cloudflare 模拟日（3 台机器，2 个会话各被观看 8 小时）的请求数不超过免费额度的 30%。
21. 前端断网 60 秒后恢复：自动重连，对话流无重复无缺失。

**界面与平台**

22. 在 Omarchy 上，对话流流式输出时，滚动和面板开合保持 120 FPS。
23. 从打开应用到看到某个 Worker 的最新回复不超过 2 次点击；应用引用的 ELY-NSH 组件不超过 20 个，组件不用玻璃材质（窗口背景模糊只在桌面端，可关闭），也没有嵌套卡片、多余分割线、副标题和解释性文字。
24. Core 在 Linux、macOS、Windows 上各通过第 5 条；前端在 5 个平台上各通过第 2 条，手机端经两种方式之一连接。

**Agent 数据与能力**

25. 测试桩发出思考、两步计划、上下文用量和斜杠命令：主线程依次记下思考、计划与轮末用量事件，会话信息带命令列表与上下文用量；图片等非文本内容记为带类型的占位。
26. agent 列表按 `initialize` 下发能力表；agent 不能分叉时追问标签保留、写明原因并禁用输入与发送；没有图片能力时没有附件入口；能力已知且没有计划模式时，新会话的权限选择器不提供计划档（能力未知、或会话已在计划档时照常显示）。
27. 权限模式设为「询问」时，测试桩的执行类工具调用出现审批卡并替换输入区底部控件；批准后文件被创建，拒绝后不创建；Core 在待审批时重启，该请求记为拒绝。
28. 发一张 png 和一个 `@` 引用的会话目录文件：agent 收到图片块与 `file://` 资源链接；`/` 列出 agent 的斜杠命令；输入区显示上下文用量环。
29. 测试桩声明 `ely-login` 登录方法并在登录前拒绝建会话时，agent 页显示登录入口；应用内登录后不再提示需登录；终端登录方法只显示命令原文。

**会话**

30. 会话目录在 git 仓库内且建会话时记下了基准提交时，每轮开始前打检查点：检查点成功、有工具调用且 diff 非空的轮显示本轮改动卡与该轮 diff；从某条消息回退后会话目录文件回到该轮开始前，可撤销，下一轮提示词说明文件已回退。
31. 运行中连发 3 条消息：输入区上方的排队卡片列出 3 条，每条可编辑、调整顺序、取消、停止并发送；停止当前轮后未立即发送的排队消息保留。
32. 会话可改名、置顶、归档；有待审批请求、或轮次结束后等你输入、失败、计划就绪的未归档会话出现在侧栏「需要处理」区，区内按最近活动排序，每行按待审批、等你输入、工作中、失败、计划就绪、完成的优先级显示一个状态；未读会话带圆点，打开后清除。
33. 首轮正常结束、agent 能分叉且生成成功时，会话标题换成 agent 生成的标题，否则保留首条消息的前 30 个字符；用户改名后不再自动改。
34. Goal 设轮数上限：达到上限后不再自动续跑或重试，转为卡住并写明原因；清单已完成时照常完成，用户排队的消息照常发出；token 预算同理。

**界面**

35. 侧栏、设置、选择器、面板与手机两级导航的切换只用淡入与不超过 8 px 的位移，无飞行与形变；运行中的会话行和工作组有微光或呼吸动画。
36. 一轮内的工具调用与思考折叠成一个工作组，标题带分类计数、耗时、编辑数与失败标记，最终回答在组外；报错或没有回答的已结束轮默认展开（已有回答后被停止且无错误事件的轮折叠）；展开后命令显示输出（失败输出以 `Exit code N` 开头时另显退出码），文件修改显示 diff（两侧合计超过 5000 行、或比较格数超过 100 万时改显截断纯文本），搜索显示结果；计划卡、错误行与 Goal 完成行按位置成行；用户消息下方有复制、编辑重发与从这里回退文件（只回退文件，不回退对话）。
37. 桌面右侧是停靠面板，标签为本轮改动、文件、Worker、追问，可开合、可调宽；手机底部抽屉用同一组标签。
38. 在本轮改动标签内提交、推送、建 PR；侧栏行显示 PR 编号，状态在读屏标签里；运行中拒绝写操作。
39. 轮次结束且需要处理、或出现新的审批请求时发桌面通知；窗口在前台且正看该会话时不发；点通知打开该会话。
40. 命令面板列出当前能执行的命令（不含打开面板本身）并可执行；快捷键可在设置里改绑、清除、恢复默认，改动在重启后保留。
41. 桌面端有在线机器且所有机器都没有会话时，主栏显示首次启动引导：已安装或自检中的 agent 及其就绪、需登录、已停用、不可用状态，选文件夹，发第一条消息。
42. 应用图标在桌面、iOS（无透明 1024）、Android 自适应三层和托盘三态上都是同一标志，与正交工业风一致。
43. 外观页的版本卡片（iOS 没有）打开时查一次最新版本并显示当前版本，可手动再查：Windows 与 macOS 显示新版本与说明，下载时显示进度，下载校验后无运行中会话可重启更新、有则只能退出时安装，排程后不能再查；Android 按下打开 APK 下载链接；Linux 在本机 Core 在线时经 Core 查，按下在浏览器打开发布页；离线、查询中、下载或安装失败时显示对应状态。应用内更新后旧 Core 在空闲时被换成新 Core，Core 有运行中的会话或 Worker 时不换。

**自动化、MCP、技能与输入区（2026-12-17）**

44. 在自动化页建一个 2 分钟后运行一次的自动化：到点在该文件夹新建会话并发出提示词，前端关闭时同样运行；会话不进文件夹分组，出现在该自动化的运行列表；会话建成后自动化关闭。
45. 在会话里让主 agent 建一个每天 09:00 的自动化：自动化页出现它，行首带 agent 标记，文件夹、agent 与模型同该会话；主 agent 能列出并删除它。
46. 到点时文件夹里有运行中的会话：这次运行等到文件夹空闲才开始。Core 停止期间错过 3 次，启动后只补跑 1 次。运行占着文件夹时，在该文件夹新建会话的提示写明是哪个自动化，并能打开该运行。
47. 规则的下次运行时刻对每天、工作日、每隔、一次都正确；夏令时跳过的那天 02:30 记为 03:30，重复的那天只跑第一次（属性测试）。
48. 在 MCP 页加一个 stdio 服务器，检查显示它的工具数；新会话里 agent 能调用它的工具；停用后新会话不再带它；值里的变量缺失时 MCP 页写明缺哪个变量。
49. 会话 agent 目录（Claude Code 为 `~/.claude/skills` 与会话文件夹 `.claude/skills`，其余 agent 为 `.agents/skills` 两处）下的技能出现在技能页该 agent 的标签与 `/` 菜单；停用后 `/` 菜单的技能区不再列它（codex 与 agy 命令区里它们自己列出的该技能照常显示），技能页里该行开关为关；从 `/` 选一个技能发送，agent 收到技能正文与技能文件夹路径；主 agent 经 `use_skill` 读到技能正文。
50. 在 20,000 个文件的仓库里，输入第 20,000 个文件名的一部分能在 `@` 菜单里找到它；光标在句中时 `@` 也能触发；文件夹可选，选中只写入文字；选中文件后 `@路径` 留在原处，发送时作为文件引用。
51. 新会话里 `/` 列出同一 agent 在该文件夹最近一个会话的命令与已启用技能，并显示参数提示；Core 重启后已有会话的 `/` 仍列出命令。
52. 发送键设为 Ctrl+Enter（macOS ⌘+Enter）时 Enter 换行、该组合键发送；设为 Enter 时 Enter 发送、Shift+Enter 换行；输入区、追问与排队编辑一致，重启后保留。
53. 输入到一半关掉应用再打开，草稿还在；发送后清空。
54. Goal 遇到额度限制错误：不计入 3 次重试，按重置时刻等待，会话显示等待重试与预计时刻；等待期间重启 Core 后继续等；排队的消息在等待期间不发出。
55. agent 报花费时，上下文用量环的提示里显示本会话累计花费。
56. 每个修过的 bug 都归到一条不变量，每条不变量都有属性测试（随机生成输入，或在有限定义域上穷举）；`docs/invariants.md` 给每条不变量写结论：已证明（穷举覆盖全部定义域，或依据代码结构的证明）、找到反例并已修复、或未证明（写明原因与测试覆盖）。`python scripts/invariants.py` 核对：每个 bug 恰好归到一条不变量；每条不变量有零个或多个 bug（隐式不变量为零个）、恰好一个结论、至少一个仓库里存在的测试；Core 与 app 测试通过。
57. 自动化保留最近 20 次运行：第 21 次运行结束后，第 1 次运行的会话（已结束、未置顶、已读、用户没发过消息）连同检查点删除，第 1 次已置顶、未读或用户发过消息时保留，其余 20 次不动；运行会话一轮结束且没有排队消息、Goal 不续时，它的 agent 进程退出，再发消息时续接重开；自动化开的会话调用 `automation_create` 被拒绝。
58. 新界面（自动化页、MCP 页、技能页、`@` 与 `/` 菜单、额度等待提示）的 fixture 测试在无头模式（含手机宽度）与 Windows、macOS、Linux 真窗口（`nsh test . --target …`）全部通过：随机窗口尺寸、浅色与深色下，布局断言无裁切、重叠、越界；动效采样断言透明度单调、位移 ≤ 8 px、无过冲。
59. `docs/acceptance.md` 有一张再审表：列出 0.1.2 发布时 TASKS.md 里的 74 个 [!] 条目，每个写结论（已修、作废、或仍未解决并写原因）。
60. 发布 0.1.3：`v0.1.3` 的发布流水线全部任务成功；`latest.json` 含 Windows 与 macOS 的 0.1.3 更新包，Android 链接指向 0.1.3 的 APK；发布页有 Linux 的 AppImage 与 deb；TestFlight 有 0.1.3 的构建。

**用户问题、安全复查与设计（2026-12-20）**

61. 远程连接调用 `agents.update`、`agents.login`、`workflows.save`、`workflows.delete`、`mcp.save`、`mcp.check`、`automations.save`、`automations.delete`、`link.get`、`link.set`、`link.deploy` 回 forbidden，本机回环通过；提示词来自远程连接的一轮里 agent 经 `automation_create` 建、`automation_delete` 删自动化被拒，本机发的一轮照常可建。
62. 会话文件夹的仓库配置了 `core.fsmonitor`、本地 filter 与 textconv 时，检查点、回退、文件树、diff 与 git 区读状态都不执行它们；全局 filter 照常。
63. 一轮删除 `.gitignore` 或放宽忽略规则后回退：此前被忽略的文件仍在，`.gitignore` 回到该轮开始前，该轮的改动撤掉；撤销后回到回退前。回退进行中，包含或被包含文件夹里的会话不开新轮；回退后手动改过文件时撤销被拒并报出；回退中途 Core 被杀，重启后可撤销状态与 undo ref 一致。
64. `checkout -b feature origin/main` 后在 git 区推送：远端 `main` 不动，远端出现 `feature` 并设为上游；推送前 git 区显示目标分支名。
65. 自动化第 21 次运行结束后，第 1 次运行未读、或用户在其中发过消息时保留。
66. MCP 页保留掩码而改了 url 或 env 的非密钥项时，保存与检查被拒；`mcp.json` 含 Ely 不认识的字段时主会话照常开，保存后这些字段仍在。
67. 主会话用真实 agent 连续跑 30 分钟（多轮工具调用、追问与排队），不出现 `send failed because receiver is gone`。
68. 技能页每个已启用 agent 一个标签：Claude Code 列 `~/.claude/skills` 与会话文件夹 `.claude/skills` 的技能，其余列 `.agents/skills`；`/` 菜单与 `use_skill` 按会话 agent 的目录；停用只作用于该目录。
69. 追问面板选同 agent 另一个已启用模型后提问，副本按所选模型回答（测试桩报告当前模型）。
70. 桌面连接页点部署：浏览器打开 Cloudflare 登录页，登录后自动部署 hub 并配对本机，连接页显示 hub 地址与手机配对码，手机用它们接入；再点一次部署不换 `HUB_SECRET`，已配对的手机不断开。
71. 自动化页页首的周视图显示本周每次计划运行；每行的下次运行是倒计时；可静音某个自动化的通知；调度因写盘失败停下时页首显示原因。
72. 全部界面没有纯黑、没有嵌套卡片与多余分割线、没有副标题与解释性文字；强调色填充上的文字与图标为白色；侧栏行文字垂直居中；次要操作只在悬停、聚焦或操作时出现；手机输入框里的长文可滚动；手机不显示远程不能做的操作。Windows、macOS、Linux 真窗口与 Android、iOS 模拟器的截图逐页核对。
73. 工具行：编辑显示增删行数，命令显示退出码与耗时，终端输出按文本显示；审批卡可用方向键、Enter、Esc 操作；`/`、`@` 菜单无匹配时 Enter 发送；停止失败时输入区报出原因；编辑排队消息时轮次结束，改动保留；git 区的提交说明与 PR 表单切换会话后还在。
74. 写入的数据文件与目录都 fsync；Windows 上 `core.json` 只有当前用户可读；UNC 路径与非回环的 `http://` hub 地址被拒；发布流水线的 checkout 不保留凭据；依赖 NSH 版本的测试用钉住的 0.9.0；手写文件都不超过 1000 行。
75. 发布 0.1.4：`v0.1.4` 的发布流水线全部任务成功；`latest.json` 含 Windows 与 macOS 的 0.1.4 更新包，Android 链接指向 0.1.4 的 APK；发布页有 Linux 的 AppImage 与 deb；TestFlight 有 0.1.4 的构建。

## 假设

以下 19 项是替你选的默认值，每一项都可以单独推翻。

1. 所有 agent 统一走 ACP。理由：ACP registry 已收录 10 个里的 9 个，omp 自带 ACP 模式，Core 因此只需要一个客户端。实验 1 若发现某个主力经 ACP 缺少关键能力，只为它补一个原生适配。
2. 只有 `main` 能改文件，用户自定义的角色也是只读。理由：多个写入者在同一目录并行，是流水线版卡住的原因。
3. 角色没有独立的 prompt。
4. ~~Swarm 只能在会话开始前勾选~~（2026-12-13 推翻，见 T60c）：Goal 随时可以开关或替换，Swarm 在主轮次空闲且无运行/排队 Worker 时随时可以开启、切换或关闭（保留原主 agent、模型与上下文）。
5. Goal 以 agent 登记的清单文件判断完成，不用模型判断。
6. Agent、模型、工作流的设置存在每台机器上，不跨机器同步。
7. 追问只对声明了分叉能力的 agent 开放，实验 3 实测声明的是 Claude Code、Codex、Antigravity、OpenCode、omp、Factory、Kimi Code。
8. Tailscale 的内嵌节点用官方的 Go 实现：Core 一侧是 tsnet 助手进程，手机一侧是 libtailscale。理由：纯 Rust 的 tailscale-rs 把 iOS 和 Android 列为不支持，并自称仍在开发中；libtailscale 依赖 socketpair，不能在 Windows 上用，所以桌面前端不内嵌节点，经本机 Core 访问其他机器。代价是构建链多一个 Go 工具链。
9. Cloudflare 的 hub 用 TypeScript 写。理由：部署按钮用 wrangler 构建自包含的子目录。
10. ~~不做推送通知~~（2026-12-15 改）：桌面端在轮次结束、需要审批和卡住时发系统通知；手机推送仍不做。
11. 仓库公开，这是部署按钮的要求。Ely Agent Desktop、Ely Core 和命令名 `ely` 是暂定名。
12. 自动化每次运行开新会话，不往旧会话里追加。理由：每次运行各有检查点与改动，失败互不牵连；Codex、Claude Code、Cindy 都这样做。规则不做 cron，3 种覆盖每天、工作日、每周某天、每隔与一次。
13. 主 agent 建自动化不需要人确认，文件夹与权限沿用它的会话。理由：你要求「主 Agent 直接创建」；Lody 要求人点确认，我们不跟。
14. ~~技能只读 `.agents/skills`~~（2026-12-20 用户推翻）：每个 agent 读自己的目录，Claude Code 读 `.claude/skills`，其余读 `.agents/skills`；技能页按 agent 分标签。
15. MCP 配置只有每台机器一份全局的，不做按项目的配置：项目级配置各 agent 已经自己读（如 `.mcp.json`）。
16. 「简洁的同时非常牛逼」按验收 58 与 72 判定；自动化页的周视图（0.1.4 起取代 24 小时时间轴）是招牌画面，不为它另加动效。
17. 「证明」不用机器证明工具（Kani 不支持 Windows）。一条不变量算已证明，当且仅当：定义域有限且测试穷举了它的全部；或 `docs/invariants.md` 写有依据代码结构的证明（此时属性测试只作佐证）。其余的，即定义域无限、没有代码结构证明、测试只覆盖其中一部分的，算未证明，交付时单列，不谎称证明。
18. 配对的远程设备能让 agent 以本人身份跑命令，Ely 不把分级当沙箱；分级只挡远程改 Ely 的持久配置与远程提示词建自动化。理由：远程本就能发提示词并自己批准，再拦 `auto`、回退与 git 区没有安全收益，只让手机丢功能。
19. 一键部署的 wrangler 由 Core 在本机跑，hub 源码内嵌在 `ely` 里，只在桌面端提供；手机端仍填 hub 地址与配对码。

## 来源

以下页面和仓库于 2026-12-10 打开核对。

- [ACP registry](https://agentclientprotocol.com/get-started/registry) 和 [registry.json 2026-09-07 快照](https://cdn.agentclientprotocol.com/registry/v1/v2026.09.07-50f99cd/registry.json)：10 个 agent 的收录情况和启动命令。
- ACP 协议：[session/fork 提案](https://agentclientprotocol.com/rfds/session-fork)、[会话配置项](https://agentclientprotocol.com/protocol/session-config-options)。
- [omp 的 ACP 模式](https://instagit.com/can1357/oh-my-pi/how-to-setup-acp-zed-editor/)，第三方教程。
- [NSH](https://github.com/longbridge/nsh)，提交 a80eba6，实现用 v0.9.0：平台、虚拟列表、WebSocket、系统栏、共享元素、Rust 扩展。
- 9 个实验的步骤、数据与发现：`docs/experiments.md`（2026-12-10 至 12-11）。
- [Noop](https://github.com/huacnlee/noop)，提交 2b04fd7：NSH 应用骨架和 Cloudflare hub 的参考实现。
- Cloudflare：[部署按钮](https://developers.cloudflare.com/workers/platform/deploy-buttons/)、[Durable Objects 定价](https://developers.cloudflare.com/durable-objects/platform/pricing)。
- Tailscale 内嵌：[libtailscale](https://github.com/tailscale/libtailscale)，提交 6e39932；[tailscale-rs](https://github.com/tailscale/tailscale-rs) 的 README。
- 六家 agent 应用的核心对比（2026-12-17）：noop 提交 4f01099、Lody 提交 d9a245e、Cindy、Orca、T3 Code 源码，Mira 公开文档；结论与取舍见 `docs/research.md`。
- 内嵌 Tailscale 的先例：[Rex 发布记录](https://releases.sh/superlogical.md)；[Supaterm](https://github.com/supabitapp/supaterm)，提交 c0dd653b，助手进程在 `native/tailnet`。
