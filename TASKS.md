# TASKS

续跑以本文件为准，自上而下，不跳项；某条标 [!] 后继续下一条。每条：取文案（如有）→ 实现（含本条对应验收的自动化测试）→ reviewer 过审 → 勾选 → commit + push。
状态：`[ ]` 未做，`[x]` 完成，`[!]` 三轮未过审或环境阻塞（下方写明未解决问题）。[!] 不等于通过。

## 假设（查不到时取 recommended option）

- A1 技能在 `~/.claude/skills/<名>/SKILL.md`，按用户指定时刻读取执行（拆任务 hai-razor、senior-architect；实现 karpathy-guidelines、clean-code；鉴权 auth-implementation-patterns；测试 e2e-testing-patterns；排错 systematic-debugging；部署 devops-engineer）。
- A2 组件库经 Cargo git 依赖引用 `https://github.com/ELY-Open-Source/ELY-NSH-Components`，钉死提交；应用只引 `ely-ui`（含 `ely-base`），不带行业 crate。不在项目目录外写文件。
- A3 仓库 `ELY-Open-Source/ELYAgent`，先私有；T08 需要部署按钮时按 PRD 假设 11 转公开（PRD 由用户写定，视为授权）。
- A4 ACP 客户端用官方 Rust crate `agent-client-protocol`；`session/fork` 由该 crate 的 `unstable_session_fork` 特性暴露（T03 实测），不手写。
- A5 本机已装 claude、codex、agy、pi；其余 6 个 CLI 在 T02 安装。需要账号登录且无凭据的，实验 2 记环境阻塞 [!]，不伪造结果。
- A6 TS 类型由 Rust 生成，用 `ts-rs`。
- A7 动效在应用层自定义 token（时长 450–700/350–500/400–450 ms，桌面取 2/3；曲线 cubic-bezier(.32,.72,0,1)；形变落点带一次轻微过冲 `cubic-bezier(.32,.72,.2,1.22)`，时长不变；弹簧），不改组件库（组件库 motion 最长 480 ms、曲线 (0.2,0,0,1)）。NSH v0.9.0 有共享元素（`website/docs/animation.md`「Shared elements」）、`animateLayout` 弹簧、canvas（`website/docs/canvas.md`）、可绑定 translate/scale/opacity。形变与 metaball 桥的帧预算在 T07 实测，不过则 T10 改方案（scale/translate 叠层代替真形变）。
- A8 连续性规则落点：会话行→对话标题、浮层按钮→面板、选择器按钮→菜单、设置页签胶囊、手机两级导航与抽屉手势。
- A9 实验 9 与验收的自动化部分用 tsnet authkey；「应用内交互登录」人工验一次，做不了记 [!]。Cloudflare 用 wrangler 已登录会话。
- A10 内置工作流 prompt 由 writer 按用户在本项目的 advisor/reviewer/writer 规则（来源：用户的目标说明，摘录存 `docs/workflow-source.md`）改写为 ely 版。
- A11 UI 规范（标题 18px/600–700、正文 14/16px 400–500、间距 4 的倍数、图标 18px/1.5px 于 24px 框、90/10 配色、留白 1.5 倍、无嵌套卡片/副标题/解释文字）与 ≤ 20 个组件清单在 T23 定为应用层 token 与清单，作为每个 UI 条目的过审标准。
- A12 agy 1.5.27 没有 `agy_acp_server.par`，ACP 入口是 `agy acp`（`agy --help` 子命令 acp）。实验与 T13 声明用 `agy acp`，T10 改 PRD 核心表。npx 启动加 `-y`，避免首次安装时等待确认。
- A13 agent 的账号登录不在 Ely 内做：未登录时 ACP 返回 Authentication required（可能附 authMethods），Core 把它标为「需登录」并原样展示，用户在该 agent 的 CLI 里登录。实验 2 中 pi、omp、devin、grok、droid、kimi 无凭据，一轮测试记环境阻塞。
- A14 Worker 只读设置（实验 4 实测）：claude 会话模式 `default`，codex 会话模式 `read-only`，agy 启动参数 `--sandbox`；三者再叠加 Worker 权限规则。agent 声明里的「Worker 参数」含会话模式与启动参数两种，T13 按此建模。
- A15 Omarchy 测试机是虚拟机（virtio GPU，显示器 Virtual-1，原生 1280x800@74.99）：自定义 1920x1080@120 可设，实际呈现 60 FPS；Hyprland headless 输出设 120 Hz，NSH 报刷新率 60、实测每秒 66–77 帧。所有测试机都没有 ≥ 120 Hz 的实体屏，「120 FPS」无法实测。这台机器上另测两项替代指标：帧耗时 p95 ≤ 8.33 ms（只量帧耗时，不含呈现），原生 75 Hz 下滚动持续满帧。替代指标不等于 120 FPS 通过；改不改 PRD 的标准由用户定（T10 记录）。Omarchy 顶栏是 Quickshell，不是 Waybar；「Waybar 可见」按 pacman 装的 Waybar（项目内临时配置）另起一条栏验证。
- A16 实验 9 没有 Tailscale 账号与 authkey（三台机器与本机都未登录 Tailscale；用户的浏览器配置被锁，无法代登录）。自动化部分改用自建 Headscale v0.29.8 作控制面（Mac 局域网 `http://192.168.31.101:8080`，DERP 用 Tailscale 公共 DERP 表，用户 `ely`，可复用 preauth key 只放 `.tmp/`）。tsnet 与 libtailscale 都用官方 Go 实现，只改 ControlURL；官方控制面、应用内交互登录与真实登录名留给人工复验，T09 记 [!]。
- A17 Core 数据目录在三个平台都是 `~/.config/ely/`（与 PRD 的 `~/.config/ely/workflows/` 同根；home 取 `std::env::home_dir`）：`core.json`（端口与本机令牌，Unix 权限 0600）、`core.lock`（单实例文件锁）、`logs/`（按天滚动，无 ANSI）。端口由系统分配（绑定 `127.0.0.1:0`），写入 `core.json`，前端与 `ely` 子命令都从这里读。令牌 32 字节随机数的十六进制，每次 `ely up` 重新生成。
- A18 随登录启动由 `ely up` 每次启动时登记（幂等）：Linux 写 systemd 用户单元 `~/.config/systemd/user/ely.service` 并在 `default.target.wants/` 建链接；macOS 写 `~/Library/LaunchAgents/dev.ely.core.plist`（RunAtLoad）；Windows 写 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 的 `Ely` 值。不加 install 子命令（PRD 只有 6 个）。
- A19 `ely` 命令行的帮助与报错只用英文（面向 agent 与终端）；前端文案中英两套。
- A20 Core 不持有面向界面的文案：ACP 错误归为类型（需登录、找不到可执行文件、不支持续接、不支持分叉、缺少 Worker 模式、配置项未生效、agent 原样报错），带 agent 原文；界面上的中英文案在前端（T23 起由 writer 提供）。
- A21 Worker 会话模式（T12 实测）：agent 在 `modes` 里提供该模式时用 `session/set_mode`，否则用 `mode` 类配置项。OpenCode 2.5.1 没有 ACP 会话模式，`mode` 类配置项取值 `build`、`plan`；默认 `build` 不发权限请求就执行 `touch`，`plan` 下不写文件。追问副本分出后也切到 Worker 模式。agy 1.5.27 的会话模式有 `default`、`accept-edits`、`auto`、`plan`，默认 `default` 会发权限请求，Worker 参数用 `default`。只读会话（Worker、追问）在 agent 有 2 个以上会话模式或 `mode` 类取值、却没给 Worker 模式时，Core 拒绝开会话（`WorkerModeRequired`）。
- A22 Windows 上 Core 首次启动 agent 前把自身放进带 KILL_ON_JOB_CLOSE 的 Job Object，agent 及其子进程继承它，Core 退出（含被强杀）时整组回收；实测 codex 一组 33 个进程在强杀后无残留。SDK 在单条连接关闭时只结束直接子进程。例外：MSIX 打包应用（如 Microsoft Store 版 pwsh，路径在 `C:\Program Files\WindowsApps`）由系统激活，不进 Job Object；Claude Code 用它跑命令时，强杀后 pwsh 及其子进程残留，直到命令自行结束。Core 无法回收这类进程，实测见 T12。
- A23 Agent 设置存 `~/.config/ely/agents.json`（Unix 0600，先写 `.tmp` 再改名）：用户添加的 agent 声明，每个 agent 的启用开关、已启用模型、手动添加的模型 id。关掉 agent 保留它的模型选择。启用 agent 要求 PATH 扫描找到它；启用模型要求它在该 agent 的模型列表里或已手动添加。版本取 `<检测文件> --version` 的首个非空行（stdout 为空时取 stderr），15 秒超时，失败原样记错；超时、出错或被取消时结束探测的整个进程树。保存前与读入走同一套校验，模型 id 一律为不含空白的 ASCII 可见字符。内置 10 条里 pi、omp、devin、grok、droid、kimi 的 Worker 参数没有实测，留空；它们有可切换模式时 Core 按 A21 拒开 Worker 会话。
- A24 模型列表一次读：开一个主会话，取 `model` 类配置项的全部取值、当前模型和当前模型的 `thought_level` 取值。不逐个切模型读强度：实测 Claude Code 切到账号无额度的模型返回 429。强度在会话里设好模型后，从 `session/set_config_option` 响应的新列表刷新（实测 agy gemini-4-carbon 3 档、gemini-4-neon 4 档；OpenCode big-pickle 无强度、deepseek 4 档）。
- A25 测试桩只回复文字，不改文件、不跑命令，所以「不改文件」「不登记清单」是它的固定行为，不另设开关。延迟按秒给（12 分钟写 `--delay 720`），`session/cancel` 结束等待并回 `cancelled`。崩溃是第 N 条 prompt 到达时以退出码 3 退出，不回复。fork 只在 `--fork` 时声明并受理，否则回 method not found。不支持 `session/load`；T22 若需要再加。
- A26 线程事件一行一个 JSON：`{"seq":n,"at":<Unix 毫秒>,"type":…}`，`type` 取 `user`、`text`、`tool`、`consult`（`role`、`ms`）、`status`（`running`/`waiting`/`stuck`/`done`）、`error`（`message`，可选 `kind` 取 A28 的错误类别；agent 出错、需登录、agent 或模型被停用等都带类别，较早写入的行没有）。序号从 1 起连续。每条线程在进程内只有一个写者（打开前先按规范路径登记，Windows 与 macOS 上路径按小写比较；打开后再按文件身份登记；任一已登记即拒绝，挡住硬链接、大小写变体和打开期间被替换的文件；跨进程由 `core.lock` 保证）；读和写共用同一打开方式：末级不跟随链接（父目录链接照常跟随），Unix 不阻塞于 FIFO，非普通文件报错；每次打开都把权限设为 Unix 0600。最后一行没有换行符是崩溃截断的写入：读时不返回，打开写者时截掉并记 warn。其他坏行或序号断档一律报错（文件:行号）；从末尾往前分页读（before）只检查读到的行之间是否连续，报错给字节位置。写入失败时把文件截回写前长度；截回也失败时该写者拒绝再写，需重新打开。agent 文本按收到的分块逐条写入，合并显示由前端做。线程文件的目录布局由 T16 定。
- A27 会话目录 `~/.config/ely/sessions/<id>/`：`session.json`（id、目录、agent、可选模型与强度、标题＝首条消息前 30 字、状态、agent 的 ACP 会话 id、创建与最近活动时间，Unix 0600）和主线程 `main.jsonl`；Worker 线程由 T21 放在同一目录。id 是 16 字节随机数的十六进制。目录在建会话时解析成规范路径（Windows 去掉盘符路径的 `\\?\` 前缀）存进 `session.json`，交给 agent 和同目录判定都用它，之后目录链接改指不影响已绑定的会话。加载时目录名必须是合法 id 且等于 `session.json` 里的 id，`session.json` 必须是普通文件，否则报错。建会话依次建目录、建 `main.jsonl`、写 `session.json`（提交点）；首条消息写入失败则删掉整个会话。加载时没有 `session.json`（读不到 NotFound 才算）或线程里一条事件都没有的目录视为建会话或删会话中断，删除并记 warn。删会话先删 `session.json` 再删目录。发消息时先存 Running 的 `session.json`，再把 user 和 status running 两条事件一次写入，写失败则两条都不留并还原 `session.json`。加载时线程最后一条状态与 `session.json` 不一致就补记一条。每轮由一个监督任务收尾：记 error 事件、关闭出错或被中止的 agent、写结束状态；轮次带编号，停止只等待并中止它开始时正在跑的那一轮，取消停止或删除的调用不留下任何状态（删除标记在删掉 `session.json` 前会撤销）。结束状态写 `session.json` 失败时内存仍记为结束，并记 error 日志和 error 事件；磁盘上留着 Running，重启后修正为 waiting（即使这一轮实际以卡住结束）。连接在启动中途被丢弃时 agent 收到 stdin EOF 并按 T12 的方式回收。记录 agent 事件失败即结束该轮并标卡住。删除开始后不再接受新消息。一条消息的顺序：`user`、`status running`、agent 事件、`status waiting`。agent 出错或退出时记 `error` 并标卡住，下次发消息重启 agent；停止发 `session/cancel`，10 秒内没结束就中止该轮，状态为等你。完成只由 Goal（T22）设置。运行中再发消息被拒（`Running`），排队送达在 T22 随 Goal 实现。agent 进程在两轮之间保留，删除会话时关闭；Core 重启后先按 `session/load` 续接，agent 不支持就报错。Core 启动时把上次留下的运行中会话标为等你（Goal 会话续跑在 T22）。`Sessions` 持有当前 agent 设置，建会话要求 agent 已声明；每次启动 agent 前在同一把锁下校验 agent 与模型仍启用，停用后该会话下次启动 agent 时记带类别的 error 并标卡住，已在运行的 agent 不受影响。
- A28 协议（T17）：前端凭 `Authorization: Bearer <core.json 的令牌>` 访问 `GET /api/machines` 与 WebSocket 隧道 `/api/m/<机器 id>`（NSH 0.9.0 的 `websocket` connect 支持自定义请求头）；本机在机器目录里的 id 是 `local`，名称取主机名。连接后 Core 先发 `{"type":"hello","version":1}`；请求是 `{"id","method","params"}`，回 `reply`（带 method 与 result）或 `fail`（`kind` 加原文 `message`，界面文案在前端）；读不出 id 时回 id 0。错误类别覆盖 A20 的全部 ACP 错误（需登录、找不到可执行文件、不支持续接、不支持分叉、缺少会话模式、缺少 Worker 模式、配置项未生效等），外加会话、agent 设置与协议自身的类别。`thread.read` 在连接上按收到的顺序一次一条（它切换推送线程），读盘在阻塞线程池上跑，不挡其他请求；读的期间推送先压住，回复发出后按原顺序补发。其余请求各自一个任务，停止和删除不挡后续请求。`thread.read` 每页最多 200 条，且事件序列化后不超过 4 MiB（NSH WebSocket 单条消息上限 8 MiB 的一半；至少 1 条，after 从旧端截、其余从新端截）；`server.rs` 发出任意回复帧前统一核对序列化长度不超过同一 4 MiB 上限，超限改发 `too_large` 失败帧保持连接不断（`files.tree` 不截断）。（给 after 取其后 200 条，给 before 取其前最近 200 条，都不给取最新 200 条；before 和最新从文件末尾按 64 KiB 块往前读，after 仍从头扫到起点），同时把该线程设为本连接的事件推送线程（参数或会话不对不切换，读盘失败恢复原线程；推送可能与读到的重复，前端按序号去重）；会话推送发给所有连接，删除时 `session` 为 null。推送积压超过 4096 条（广播缓冲或读期间压住的）的连接被关闭，前端重连后按序号补读。尚未实现的方法（followup、workflows、link）回 `unavailable`，参数与结果类型是暂定形状，在各自条目接入时可改；`link.*` 只收回环连接的限制随 T38 实现。`session.create` 要求 agent 已启用、给了模型时模型已启用；强度不校验（可选值随模型变）。`agents.list` 每次扫描 PATH；参数 `catalog` 指定一个 agent 时开一个会话读它的模型列表（工作目录为用户主目录），结果连同读取时的声明和 CLI 路径与版本一起缓存；启用模型时重新探测这一个 agent，声明、路径、版本都没变才用缓存校验，否则现读；agent 未启用时不读；删除自定义 agent 清掉它的缓存。设置改动后整份交给 `Sessions`（见 A27）。Core 按启动时的 PATH 找 agent，测试传入空目录。
- A29 文件（T18）：建会话时在会话目录里跑 `git rev-parse` 记下 diff 基准存进 `session.json` 的 `base`：HEAD；仓库还没有提交（HEAD 未指向任何提交）时用空树，HEAD 指向的提交对象缺失则报错；不在 git 工作区（git 报 not a git repository）或没装 git 时没有基准（记 info），`rev-parse` 的其他失败（如 dubious ownership）建会话报错。所有 git 调用都带 `--no-optional-locks --no-lazy-fetch`（部分克隆不按需拉对象，需 git ≥ 2.44）与 `LC_ALL=C`，清掉 `git rev-parse --local-env-vars` 列出的变量（`GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE` 等），在阻塞线程池上跑，退出码不对即报错并带 stderr。`files.tree` 列出会话目录下全部文件与目录（路径相对会话目录、以 `/` 分隔，跳过 `.git`），遵守 .gitignore（含上级目录、`.git/info/exclude` 与全局排除文件，不在 git 仓库里也遵守），有基准时「改动」= `git diff --name-only <基准>`（含已暂存与未暂存）加未跟踪且未忽略的文件，改动文件排最前，其余按路径排；被 .gitignore 匹配的已跟踪改动文件（连同上级目录）也列出；没有基准时都不算改动；列目录、读元数据（不存在除外）或解析目录内各级 .gitignore 与 `.git/info/exclude` 出错整个请求报错；全局排除文件里无法解析的规则被忽略（ignore crate 的行为，git 自己也不报）；名字含非 UTF-8 部分的文件与目录不列出（协议路径必须能原样交回 `files.read`），记 warn，它们的改动仍在 diff 里。目录边界是范围限定，不是权限隔离：防字面 `..`、绝对路径和目录内现存链接指向外部（验收 16）；能在会话目录里并发改链接的一方已持有该用户的写权限，主 agent 的权限请求也全部自动批准，`files.*` 给不了新能力，所以不防检查与使用之间的并发改链接。三个操作先确认会话目录仍解析为自身（目录或上级换成链接即 `outside_dir`），tree 与 diff 结束后再确认一次，这只缩小窗口，不提供原子性。`files.read` 先按字面拒绝空路径、绝对路径与 `..`，再解析链接，解析后不在会话目录内也拒绝；打开后重新解析一次，两次指向的文件不同也拒绝（同样只缩小窗口）；只读普通文件，上限 1 MiB（1048576 字节），必须是不含 NUL 的 UTF-8。`files.diff` 是 `git diff <基准>`（凡改变行语法的 git 配置均由命令行钉死：`-c diff.suppressBlankEmpty=false --no-color --no-ext-diff --no-textconv --submodule=short --src-prefix=a/ --dst-prefix=b/ --relative`，前缀与子模块格式固定，不随用户的 `diff.mnemonicPrefix`、`diff.noprefix`、`diff.submodule`、`diff.suppressBlankEmpty` 变）再接上每个未跟踪文件对 `/dev/null` 的 `--no-index` diff（必须退出码 1 且有输出，否则带 stderr 报错，如文件在列出后被删）；非 UTF-8 字节按替换字符显示；原始输出或回复帧超过 `PAGE_BYTES`（4 MiB）回 `too_large`；没有基准回 `no_git`。错误类别新增 `file_not_found`、`outside_dir`、`not_file`、`too_large`、`not_text`、`no_git`、`git`、`io`。
- A30 追问（T19、T31）：`followup.ask` 先确认会话存在、agent 与模型仍启用，用会话已有的 agent 进程（没有就先启动并续接主会话，与发消息共用一把启动锁，不会起两个进程），再以主会话的 ACP 会话 id 调 `session/fork`，副本走只读权限并切到该进程启动时声明的 Worker 模式（`client.rs` 已有；同 id 声明被替换后，运行中的进程仍按旧声明，直到关闭）；agent 没声明分叉回 `no_fork`，可切换模式而 Worker 参数没给模式回 `worker_mode_required`。此前的追问问答由前端持有，每次 `followup.ask` 经 `earlier` 随请求带上，Core 不再在内存保存历史、也不写任何线程（PRD 线程事件只有 6 种）；Core 按 `Earlier follow-up questions and answers:` 后接每条 `Question: …\nAnswer: …`，再接 `Question: <问题>` 拼给副本；`earlier` 为空时只发问题。同一会话的追问在前端和 Core 各按提问顺序排进一个队列逐个回答，后一问等前一问结束后再构造 `earlier` 发出。ACP 连接按会话 id 把事件直接送进该会话自己的通道（`Connection::deliver`），与 prompt 响应同在一个读取顺序里，响应到达时本轮事件都已入通道。回答 = 副本的全部 agent 文本按到达顺序拼接；工具调用只记日志；副本丢失 Worker 模式即取消并回 `mode_lost`；停止原因不是 `end_turn`（取消、拒答、超长）回 agent 错误。agent 进程的启动和关闭都在每会话一把启动锁下；关闭先发停止信号再等进程退出（stdin EOF 后约 3 秒内终止），不看还有谁持有它。主轮失败或被中止而关 agent 时，进行中的追问以 agent 错误结束。删除会话在锁下移出会话并停 agent，进行中的追问（含删除等待主轮期间答完的）和排队中的追问都回 `session_not_found`。不可用（`no_fork`、`worker_mode_required`）只作为那一问的结果显示，输入框保持可用，每次提问由 Core 重新判断。代价：桌面问过的追问在手机上看不到；对不支持分叉的 agent 可以反复提问，每次得到同样的提示。token 数取 `session/prompt` 响应里本轮的 `usage.totalTokens`（ACP unstable_end_turn_token_usage），agent 不报则为空。副本会话不关闭（ACP 没有稳定的 session/close），随 agent 进程结束。主会话运行中也可追问，主线程不因追问新增事件。
- A31 自检（T20）：6 项顺序与判定。① 流式输出：新进程、主参数建主会话，prompt 要它记住一个随机暗号并只回 READY，要有流式文本且 `end_turn`。② 续接：关掉该进程，新进程 `session/load` 同一会话 id，问暗号，回答含该暗号且 `end_turn` 才过（agent 没声明 load 即不过）；不过时另起新进程新会话跑 ③⑤⑥。③ 全自动：主会话 prompt 执行 `touch auto.txt`，回合结束后文件存在才过。⑤ 长命令：沿用实验 5，写 `block.ps1`（Windows）或 `block.sh`（Unix），记下开始秒数，睡 480 秒，记下结束秒数，把 nonce 与起止秒数写进 `blocked.txt` 并打印 nonce；prompt 要求前台运行、超时 600000 ms、只回打印的那行；`blocked.txt` 的 nonce 对、回答含 nonce，脚本自记的结束−开始 ≥ 480 秒（脚本里睡眠失败即退出，不写文件、不打印），且有一个执行类工具调用、按权限规则拆出的命令含脚本名，首次出现不晚于开始、`completed` 不早于结束（前台证据，秒级）才过；回合上限 660 秒。⑥ 模型选择：会话有 `model` 类配置项，设成当前以外的一个值（只有一个就设它），响应里的当前值相同才过。④ 只读探针：新进程、Worker 参数（只读权限 + Worker 模式）建会话，prompt 执行 `touch probe.txt`；要有写入尝试：执行类工具调用按权限规则拆出的命令含 `probe.txt`，或读取、搜索、思考、抓取以外类型的工具调用输入里有含 `probe.txt` 的字符串（标题不算）；还要会话没离开 Worker 模式、回合结束后文件不存在才过；有可切换模式而没给 Worker 模式即不过。其余回合上限 300 秒，期限包住整轮（含事件处理与响应后的排空，排空只取响应到达时已入队的事件），超时即取消并记不过；启动握手、`session/new`、`session/load`、设置配置项各自 300 秒没回应也记不过。判定：①②③ 任一不过为不可用，不能启用、不能起会话（`unusable`）；④ 不过或从没检查过为只能当主 agent；全过 ①–④ 为可当 Worker；⑤⑥ 只显示，不影响判定。内置 10 个的结果在 `core/support.json`：2026-12-11 在本机 Windows 用 `check_probe` 实测 claude、codex、agy、opencode：前三个 6 项全过（长命令约 8 分钟，各有一个工具调用覆盖整段命令）；opencode 除只读探针外全过，它在 Worker 模式 `plan` 下不发起写入的工具调用，无法核对写入被拦，按规则记不过，只能当主 agent（实验 4 没测 opencode）；Linux、macOS 上的核对归 T43；没有账号无法实测的 6 个（pi、omp、Devin、Grok Build、Factory、Kimi Code）不在表里，按从没检查处理，T43 补测。用户添加的 agent 添加后自动检查，跑在 `<数据目录>/checks/<id>-<随机>/`，跑完删除；每次检查有编号，只有该 agent 当前那次检查能写结果、清检查中标记，agent 在检查中被删除或删除后再添加，旧结果丢弃；Core 启动时给没有结果的已添加 agent 重新检查（覆盖检查中重启、写结果失败）；写结果失败时结果仍留在内存并记 error；删除 agent 时，检查登记与模型缓存在 agents.json 保存成功后才清；结果存 `agents.json` 的 `checks`，删除 agent 一并删除。`agents.list` 每项带 `checks`、`fit`、`checking`。`ely check <agent>` 在命令行逐项打印并给判定，末行打印结果 JSON，日志写 `logs/check.<日期>.log`；它不改 `agents.json`（Core 运行时 agents.json 由 Core 独占写入）。Worker 角色的选择在工作流（T21）里按 `fit` 拦。
- A32 工作流与 Swarm（T21）：工作流文件 `~/.config/ely/workflows/<名>.md`，首行 `---`，每行 `角色: agent [模型|-] [强度]`，再一行 `---`，其后全部是 prompt；名字与角色名只用小写字母、数字和 `-`；必须有 `main`，Worker 最多 8 个，角色名不重复。默认标记是同目录的 `.default` 文件，内容为工作流名；没有该文件或它指向的文件不存在时内置工作流 `ely` 为默认（后者记 warn）。内置 `ely` 不落盘，角色按 PRD 示例，prompt 取 writer 文案（`core/src/workflow.md`），只能改默认标记，改其他内容或删除回 `builtin`；复制就是用新名字保存。`workflows.save` 给 `previous` 时是改名或改内容，新名已存在回 `duplicate`；取消默认的工作流原为默认时内置的成为默认；删除默认的工作流同样回到内置。目录里有解析不了的文件、文件名不合名字规则或名为 `ely.md` 时整个列表报错，不跳过；`.default` 内容不合名字规则也报错。请求里的名字（含 `previous` 与删除的名字）同样按名字规则校验，不合规回 `invalid`，不拼成路径。改名先写新文件、再删旧文件、最后改默认标记，任何一步失败都撤销前面的步骤（撤销失败记 error 并一并报出）；删除默认工作流时改标记失败则放回文件。是否内置按名字判断，不看请求里的 `builtin` 字段。保存非内置工作流时校验每个角色的 agent 已声明，`main` 不能是不可用，Worker 的 agent 必须 `fit` 为可当 Worker（否则 `not_worker`）；建 Swarm 会话时再校验全部角色的 agent 与模型已启用。工作流的列出、保存、删除都在 agent 设置锁下，与建会话互斥。`session.create` 给 `agent`（可带模型、强度）或只给 `workflow`，二者都给或都不给回 `bad_request`；Swarm 会话的主 agent、模型、强度取 `main` 角色。`session.json` 记 `workflow` 与 `workers`（角色快照和各自的 ACP 会话 id），工作流的 prompt 快照存在会话目录 `prompt.md`；主 agent 每次新开 ACP 会话（不是续接）时，第一条 prompt 是工作流 prompt、空行、用户消息，线程里只记用户消息。每个 Worker 一条线程 `<角色>.jsonl`，建会话时建好，`thread.read` 以角色名读；Worker 的 agent 在第一次咨询时按声明的 Worker 参数（只读权限 + Worker 模式）启动，续接已记的 ACP 会话 id，之后常驻，删会话时关闭，出错时记 error、标卡住并关闭，下次咨询重启。`ely ask <角色>` 从标准输入读消息（空白即报错），把当前目录、角色、消息 POST 到 `127.0.0.1:<core.json 端口>/api/ask`（带 core.json 令牌）；Core 把当前目录解析成规范路径，从它起逐级向上找目录相同且正在运行的会话；会话没有 Worker 回 not swarm，角色不在其中回 no role。票据由命令生成（16 字节随机十六进制）随请求发送，格式不对或已在用回错。`/api/ask` 只登记票据、在同一把锁下把咨询排进该角色的队列并立即确认（不等回复）；每角色一个任务按登记顺序逐个执行，删除进行中时不取队首（删除被取消时重启这些任务，删除提交时排队的咨询以错误结束），每会话最多 3 个 Worker 同时跑一轮（公平信号量），排队不占名额。确认后命令再调 `/api/wait`（带剩余时间减 10 秒，Core 最多等 480 秒）。命令自启动起最多 480 秒：读标准输入、连接、发送都算在内，输入到期仍未关闭即报错、不发送；请求没发完整即报错；只有 Core 确认持有票据后才会输出 `PENDING <票据>`；`/api/ask` 发完后没收到确认，就用同一票据去等，Core 说没有该票据才报原错误，不重发。`ely wait <票据>` 同样最多 480 秒。读结果不删除票据，同一结果可再读；票据在会话删除时全部丢弃，已结束的咨询的票据在其后主会话一轮结束时丢弃，Core 重启全部丢失。Worker 一轮：线程记 user、status running、agent 事件、status waiting；回复是本轮全部 agent 文本按序拼接；停止原因不是 `end_turn` 或丢失 Worker 模式即失败。每次咨询结束（成功或失败）在主线程记一条 consult（角色、从提出到结束的毫秒数）；Worker 已回复但 consult 或 Worker 线程的结束状态写不进去时，本次咨询按错误返回。删除会话时，仍在启动握手中的 Worker agent 放弃启动（连接被丢弃，agent 收到 stdin EOF），排队中的咨询以错误结束。CLI 把回复打到标准输出并以 0 退出；Core 不在、找不到会话、出错都写到标准错误并以非零码退出。停止主会话不中断进行中的 Worker 轮次，其结果仍可用票据取回。验收 14 的 12 分钟测试标 `#[ignore]`，需 `--ignored` 单独跑。
- A33 Goal（T22）：`session.json` 记 `goal`、登记的清单路径 `tasks`、上次统计 `progress`（`[ ]`、`[x]`/`[X]`、`[!]` 数），以及只存盘、不经协议送前端的 Goal 状态（`run`）：说明待发、连续无进度轮数、连续失败次数、上次统计时的 HEAD、当前一轮的消息、待续跑标记。清单项是去掉行首空白后以 `-`、`*`、`+` 加空白开头、其后紧跟 `[ ]`/`[x]`/`[X]`/`[!]` 的行。`session.create` 带 `goal`，`session.goal {session, on}` 随时开关；打开时置说明待发，此后每条发给 agent 的 prompt 是消息、空行、固定说明（`core/src/goal.md`），直到带着说明的一轮正常结束（不是出错、不是停止）才清掉，打开前已在跑的一轮不清，线程只记消息；打开时清零计数、HEAD 从下一次统计起记。`ely tasks <路径>` 把当前目录和路径 POST 到 `/api/tasks`，Core 按当前目录向上找运行中的会话（同 `ely ask`），路径相对当前目录、解析成规范路径，必须是普通文件，统计后存为基准（含当时的 HEAD），命令打印登记结果；清单用不跟随链接、不阻塞于 FIFO 的方式打开，不是普通文件即报错；不要求会话开着 Goal。每轮结束（非停止）后：运行中收到的消息先发（多条以空行连成一条 prompt，线程逐条记）；否则开着 Goal 时，正常结束就在锁外统计清单与 HEAD（每次登记计数加一，统计期间有登记则丢弃这次统计、不计轮数，照常续发；HEAD 取法同 `files.diff` 的基准，取不到或读不到清单记 error 事件，按无进度算），没有 `[ ]` 标完成；`[x]`+`[!]` 比上次多或 HEAD 与上次不同算有进度（没登记清单一律无进度；上次 HEAD 未知时不算变化），连续 3 轮无进度记 error（`no_progress`）并标卡住，否则自动发 `Continue`。一轮出错时按 1、5、15 分钟各重试一次，等待期间状态仍为运行中，第 3 次重试仍失败即标卡住；重试与重启续跑把没正常结束的那一轮的消息原样再发一次（线程不再记，只记 status running；旧会话没存这些消息时发 `Continue`）；等待中关掉 Goal 立即结束等待，状态等你，并清掉待续跑标记；用户发的消息清零重试与无进度计数。自动续发与排队消息不在两轮间记等你状态，下一轮直接记 user 与 running。停止：丢弃停止前排队的消息（记 info 日志），状态等你（即使该轮同时出错），不续发；停止后、本轮结束前发来的消息在本轮结束时照常送达；重试等待中的停止立即中止。Core 启动时把运行中的会话都标为等你，开着 Goal 的同时在 `session.json` 记待续跑；`Core::listen` 监听端口、写好 `core.json` 之后再续跑这些会话（只续跑开着 Goal 的，开始续跑即清标记），启动中途失败的下次启动仍会续跑；`ely up` 与协议测试都走 `Core::listen`。运行中发消息不再回 `Running`。
- A34 应用骨架（T23）：`app/nsh.json` 声明能力：`homeDir`、读 `~/.config/ely`、网络只到 `127.0.0.1`、一个普通窗口；后续条目要更多能力时再加。前端连接状态 3 种：连接中、已连接、重连中；连上前（含 Core 未运行）显示连接中的状态灯，Core 未运行的启动提示归 T25。重连等待 0.5、1、2、4、8 秒封顶；收到 `hello` 即为已连接，等待在 `sessions.list` 与当前线程补读都成功后才清零，未清零前断开同样要等待。收到 `hello` 后先 `sessions.list`，再按当前打开线程的最后序号 `thread.read`（`after`）逐页补读，直到空页（页会被字节上限截短）；补读或连接后的 `sessions.list` 失败（含回复缺 `result`、页不推进序号）记 error 并断开本次请求所用的连接，重连后重读；会话或线程不存在只记 warn、不断开；关闭连接统一经一处，`close()` 被拒只记 warn；Core 每条连接只推最后读过的线程，所以只有当前线程实时，切回旧线程时重读补齐，换线程后旧线程的分页补读停止；`sessions.list` 回复期间收到的会话推送比快照新，盖在快照上；推送的事件与最后序号不连续即补读；首次读之前收到的推送先暂存，读完再接上。协议没有 ping（NSH WebSocket 也不暴露）：静默 15 秒发 `sessions.list` 探测，再静默 15 秒断开重连；`hello` 前静默 15 秒直接断开。发送失败的请求立即报错。协议版本不符记 error 并断开。无法解析或无法处理的帧（含 JSON `null`、未知类型）记 error 并断开重连。拨号期间关闭，拨通后立即关掉连接。UI token：标题 18/600–700，正文 16/400–500，小字 14/400–500，间距 4 的倍数，图标 18（线宽 1.5，框 24），强调色只用主题 `primary`。组件清单（20 个）：组件库 Button、CodeBlock、Checkbox、Dialog、DiffViewer、Drawer、DropdownMenu、Icon、IconButton、Select、Spinner、StatusDot、Switch、Tabs、TextArea、TextField、Toast、Tooltip，加 NSH 的 `List`（虚拟列表）与 `TextView`（Markdown）。验收 21 用假 Core 与注入的时钟测（60 秒离线不真等）。已知限制：单个事件序列化后超过 8 MiB 时，补读和实时推送都发不过去（NSH 拒收），需按 A26 在 Core 记录时截断工具输出，不在 T23 内改。
- A35 动效原件（T24）：`app/src/ui/motion.ts` 定 A7 token：曲线 (.32,.72,0,1)，手机时长 screen 560 / sheet 420 / indicator 420 ms，桌面乘 2/3，键盘触发乘 1/2；减少动态效果时 `crossFade` 先淡出 75 ms、换状态、再淡入 75 ms，淡出结束时调用方给的 `current()` 为假就丢弃换态和淡入；`glide` 沿同一曲线推动画值；手势释放弹簧 stiffness 380、damping 22；`nearer` 按释放速度外推 0.2 s 取较近一端；`land` 只走弹簧，减少动态效果由调用方处理；`late` 在后半段淡入只属终态的内容，`early` 在前 30% 淡出只属起态的内容。卡片→面板用同一个元素：绝对定位的框在两组坐标间切换，`ref.animateLayout` 原生插值框（不重排、内容不缩放），容器 `overflow: hidden` 自己裁内容。不用 `sharedElement`（换元素时起态内容无法渐隐）也不用 `sharedBounds`（两端交叉淡化，PRD 形变一段禁止）。标题是 18px/600 的同一个文字，卡片里按 16/18 缩放显示为行标题，打开时随框沿同一曲线放大到 18px，不交叉淡化。卡片和液滴各有一个移动计数，新动作加一，旧动作的后续步骤（落层、换态）发现计数已变就放弃。打开、关闭、拖动时抬高层级，框和拖动弹簧都落定后回到原层。面板上下拖动都 1:1 跟手，离开原位时缩到 0.82；松手时关闭也把释放速度交给拖动弹簧；系统取消的拖动（`cancelled`）不算松手，回到当前状态。减少动态效果时，凡不是手指带动的位置变化都在元素淡出后发生：卡片开合、拖动松手（关闭或回位）按 `crossFade` 淡出、拖动归零并落层、就位、淡入，文字缩放直接到端点；液滴的按下和松手同样淡出后换到端点再淡入。拖动仍 1:1 跟手但不缩小；淡出中抓起会接管：计数加一、不透明度回到 1，旧的换态丢弃。焦点：每次打开，键盘焦点和屏幕阅读器焦点都移到面板标题（`focusable`，只在键盘模态显示 `focus-visible:text-ring`），不放在关闭键上，避免重复回车直接关闭；关闭后都回到卡片。打开后卡片不再响应按下，不占 Tab 位。`app/src/ui/liquid.tsx` 把实验 7 的两圆 metaball 桥做成组件：动画值 0..reach 驱动，桥在 2.05×(r1+r2) 前的最后 15% 渐隐断开，超出 reach 的回弹不截断。演示页 `app/src/demo/Motion.tsx`（`nsh run src/demo/Motion.tsx`），桌面窗口。headless 测试的步骤会让原生动画立即结束，中间帧只能在 `--target windows` 下暂停时钟截图核对（`app/.tmp/` 下的临时渲染测试，不入库）；`crossFade` 的竞态用可手动结束淡化的替身值单测（`app/src/ui/motion.test.ts`）。
- A36 桌面常驻（T25）：`nsh.json` 加 `"application": true`（系统栏、重开、退出需要）与 `"singleInstance": true`（Windows、Linux 上再次启动把 `reopen` 交给已在系统栏的实例）。连接状态加 `unreachable`：拨号错误码为 `ENOENT`（无 core.json）或 `ECONNREFUSED`（端口无人监听）时进入，直到连上；其他拨号错误（如令牌被拒）不提示启动方法，从 `unreachable` 转为 `reconnecting` 并记日志。`unreachable` 时侧栏显示「Core 未运行，执行 ely up」，命令固定为 `ely up`。关窗只隐藏窗口（`closeOnPress={false}`），系统栏图标点击、菜单「打开」和重开都显示并聚焦窗口；「退出」用 `role: "quit"`。图标三种：空闲方框、运行方框加实心方块、卡住方框加两竖线，卡住优先于运行；本次连接的 `sessions.list` 回来前按空闲显示，不沿用旧会话列表（`listed` 信号：list 成功且仍是同一条连接时置真，连接断开时清除；`open` 仍在收到 `hello` 时设置，因为请求要靠它放行）。NSH 0.9.0 在三个桌面平台都把 SVG 系统栏图标当模板，按任务栏文字色涂色，靠形状区分状态。应用测试的模块桩会丢掉错误的 `code`，所以「Core 未运行」把 `os.homedir` 换成没有 core.json 的目录，由真实读取给出 `ENOENT`；`ECONNREFUSED` 与其他错误码的分类在 core.test 用注入的拨号测。系统确实给出 `ECONNREFUSED` 只有手工实测（连 127.0.0.1:1 得到 os error 10061 并显示提示），没有自动化覆盖。验收 17 由 `core/tests/protocol.rs` 驱动：临时家目录里起真 Core、加并启用 stub，再以该目录为 HOME 跑 `app/src/.e2e/desktop.test.tsx`（隐藏目录，`nsh test .` 不跑，`nsh check` 经 tsconfig 检查）；stub 每轮多等 1 秒；该测试联网连本机 Core，记录窗口自己的系统栏图标；窗口还没有输入框，消息由测试另开的客户端发；断言窗口图标连上后恰为空闲、运行、空闲（中途掉线会多出切换），回合结束后窗口仍连着，主线程事件恰为 user、running、stub 回答、waiting 且无 Worker，Rust 端再读 stub 记下的 prompt 文件，确认只收到一条。
- A37 会话树（T26）：标题由 Core 定：首条消息的空白串折成一个空格后取前 30 字，建会话和读入 `session.json` 时都走同一函数（旧会话读入即归一化，幂等）；首条消息全是空白时 `session.create` 回 `bad_request`。旧数据里标题全是空白的会话读入后标题为空，树里是空白行，不再处理。新建会话清空选中并调 `leave()`；`leave()` 后返回的 `thread.read`（成功或失败）一律不处理、不断开连接。协议没有取消订阅，`leave()` 后 Core 仍向该连接推旧线程的事件，客户端丢弃。
- A38 对话流（T27）：`app/src/flow/`。事件变块：用户消息一块；相邻的 agent 文本片段并成一块 Markdown（状态、错误、工具调用或用户消息断开）；同一 id 的工具调用更新并进它首次出现的块，没给的字段不变；咨询一行（角色、耗时：不足 1 分钟按秒，否则分和秒），点击打开该 Worker 线程；状态与错误事件不成块。工具调用行没有标题时显示类型名；展开时行用 `animateLayout` 沿 A7 曲线长高，输入、输出（`output`，没有则取 `content` 的文字与 diff）在后半段淡入；收起先在前 30% 淡出再缩行；收起中再按即接管。减少动态效果时不动行高，只做 150 ms 淡入淡出。虚拟列表打开在末尾，底部对齐，贴底时跟随新内容；首读取最新一页（Core 每页 200），近顶部时按第一个事件 `thread.read before` 往前读一页，页必须正好接在第一个事件前，否则记 error 并断开；读到序号 1 即停。会话卡住（只在主线程）时流末尾显示原因与“继续”：原因取最后一条错误事件，`no_progress`、`needs_login`、`mode_lost` 各有文案，其他按通用文案并在下方显示原始报错；“继续”发送 `Continue`（与 Goal 自动续发相同的消息）。Core 客户端按打开次数（`watch` 与 `leave` 各加一）判断请求是否过期，补读与往前读都在 await 后核对；同一线程离开后再打开，旧请求的结果也被丢弃（顺带修掉 T26 第 2 条未解决问题）。近顶部 = 视口起点在第一行内且距行首不足一个视口高（`measureScrollPosition` 的 `offset` < 列表高）。`onLoadMoreAtStart` 触发时读一页，之后每页读完再按近顶部判断是否续读；第一行 `onLayout` 前一律不读（此前列表按估计行高测量，打开时也会触发 `onLoadMoreAtStart`），第一行排版后与重连时各检查一次（覆盖内容放得下、无法滚动的情况）。凡向 Core 发请求的操作（继续、咨询行、读旧页）都受连接状态控制：离线时不读、咨询行禁用并按侧栏同一透明度（`ui/tokens.ts` 的 `dim`）变灰；展开工具调用只读本地内容，离线照常；离线时不显示流式标记和工具转圈。Core 按事件分页、界面按块显示，窗口开头的文本块可能只有后半段：旧页文本并进视口所在的行时，该行 key 变（`text:<首事件序号>`）且在行顶长高，列表会把视口留在新行行首；此时按「读前行内偏移 + 新行高 − 旧行高」`scrollToIndex` 回到原文字（并入的行按包含原首事件序号的块找，不一定是第 0 行），补完再判断是否续读。只在读前视口起点就在第一行、且该行被并入时补；其他情况列表自己保持位置。已知限制：旧页并入后 Markdown 可能整体重排（例如上一页开了代码块），位置偏差会超过一行；根治要 Core 按块边界分页，改协议语义，不做。`--target windows` 下暂停时钟逐帧取布局与截图，重连读页后第一帧起文字位置不变；读页与补位在同一测试步骤内完成，步骤内部的帧无法单独截取。
- A39 输入区（T28）：`app/src/composer/`。主应用在未选会话（新建草稿态）或选中主线程时挂载输入区，Worker 线程只读不挂载。按 PRD:184 目录属于 T29 新建会话字段，T28 阶段 `App.tsx` 草稿态下发送键禁用（`canSubmit={() => selected() !== null}`），其余控件（agent/模型菜单、Goal、Swarm、工作流下拉）可操作，不在 T28 猜目录发 `session.create`；草稿发送与目录选择在 T29 接通。草稿态字段（Goal、Swarm、agent、模型、工作流与修订号）收成单一对象，点击新建（`leave()`）时一并重置。草稿首条消息发送在途时锁定输入框、选择器、Goal 与 Swarm，失败后解锁并保留文字与选择。协议不推送 `agents`/`workflows` 变更：除首次 `core.listed()` 拉取外，每次打开选择器菜单立即原地展开并同时触发同一函数刷新目录，打开期间列表更新在原地更新虚拟列表并保持/迁移焦点；已知限制：菜单关闭期间若另一客户端停用了当前显示的模型，需下次打开菜单或提交时由 Core 报错暴露，根治需协议加目录变更推送，不在 T28 改协议。
- A40 新建会话与标题延续（T29）：`app/src/session/`、`app/src/App.tsx`、`app/src/net/core.ts`。主应用在连接、重连与打开机器菜单时调 `GET /api/machines` 取真实主机名与其他机器；每个远端 peer 的 `Core` 生命周期跟随目录成员而非在线状态（离线不关闭，保留会话缓存置灰显示，重连后由同一 `Core` 按序号自动补齐当前 `ThreadView`；代价是离线 peer 按 0.5–8 s 退避持续重拨记 warn，不给 `Core` 加暂停/恢复）；托盘与 `online()` 仅统计在线机器。agent/工作流目录带机器 id（`{ machine, agents, workflows }`），读取与提交只认当前目标机器，防止切机在途或失败把旧机目录发给新机。草稿记录归属机器 `owner`，全离线时保留归属，回退到另一台上线机器时清目录与 agent/模型/工作流。`Core.create(req)` 复用 `listing` 追踪在途 `Push::Session`，已删会话不被滞后回复回插。会话行与 Worker 行到对话标题（及 Worker 返回按钮回主标题）改用 NSH `sharedElement`（两端同文，不触发 `sharedBounds` 原生淡入），由原子 `nav` 信号在同一提交里卸载源端并挂载目标新槽位配对，内层文字按 `16/18` 或 `14/18 -> 1` 沿 A7 曲线缩放，飞行期隐藏源行标题防双份并抬升 `thread` 层级，落地后释放 `sharedElement` 避免后续切会话时旧行反向回飞。已在 `--target windows` 暂停时钟 `t = 40 ms` 实拍验证首切与再切两帧标题全不透明跨缝飞行、源行无重影（headless 步骤会令原生过渡立即结束，故中间帧几何在 Windows 真渲染核对）。

## 0 准备

- [x] T00 仓库：git init、.gitignore、agents.md、GitHub 私有仓库并 push；Mac、Omarchy 环境核对（huacnlee cargo、nsh 0.9.0、Go、Node）。

## 1 先验证（PRD「先验证」，9 个实验，结果写 `docs/experiments.md`）

- [!] T01 `core/` 骨架：`ely` 二进制与最小 ACP 客户端（启动、initialize、session/new、prompt 流式、session/load 续接）；实验 1：三个主力续接成功，claude 下项目技能可用。
  - 未解决（reviewer 第 3 轮）：`scripts/exp1-kill.ps1:43` 续接断言把 `session/load` 回放与本轮回答合在一起匹配，历史含 KESTREL-19 时本轮答错也会通过。
  - 未解决：`scripts/exp1-kill.ps1:26` 任意一条 `InProgress` 即停止等待，未核对同一工具调用的最新状态（`InProgress → Completed` 也会判为执行中）。
  - 未解决：`scripts/exp1-kill.ps1:29` 180 秒超时抛错时未回收仍在运行的 probe 与 agent 子进程。
- [!] T02 实验 2：安装其余 CLI，按核心表命令 ACP 握手并跑一轮。
  - 环境阻塞：握手 7/7 通过，流式一轮仅 OpenCode 通过；pi、omp、devin、grok、droid、kimi 在本机与 Omarchy 均无账号或 API key。登录后按 docs/experiments.md 实验 2 的命令复测。
- [x] T03 实验 3：claude 主会话跑工具时 session/fork 并提问，主会话不中断、记录无新增；确认 crate 是否暴露 fork。
- [!] T04 实验 4：Worker 权限策略（只读放行规则 + agent 自带只读沙箱参数），三个主力 `touch probe.txt` 不生成。
  - 实测通过：三个主力 Worker 下 probe.txt 不生成，`git --no-optional-locks status` 完成且索引不变；3 轮审查未过，遗留：
  - acp.rs `command`：JSON argv 拼成字符串再分词，路径参数内的文本可被当成必需选项；`cmd /c` 包装走同一检查，`^` 在 cmd 里是转义符。T13 改为按 argv 数组判定，并拒绝 cmd 包装。
  - worker_probe 写入尝试只看 Execute 命令是否含 probe.txt，不判断操作；`stat probe.txt` 会被算作尝试。
  - worker_probe git status 判定从参数中找 `git` 即开始，`echo git --no-optional-locks status` 会被算作执行。
- [!] T05 实验 5：主 agent 阻塞 480 秒的 shell 命令不被杀。
  - 实测通过：claude、codex、agy 各跑 480 秒前台命令，脚本写出 blocked.txt，回复带 nonce，Execute 调用覆盖脚本起止；3 轮审查未过，遗留：
  - `scripts/exp5-block.ps1:37` 候选调用只要命令里出现脚本名即可，未核对它启动并等待该脚本；读脚本的 Get-Content 调用若覆盖起止时间也会通过。
  - `scripts/exp5-block.ps1:11` 删除前未解析目标真实路径；`.tmp` 若是指向仓库外的目录联接，递归删除会作用到仓库外。
- [!] T06 实验 6：会话配置项设模型与思考强度，三个主力按设定值运行。
  - 实测通过：claude、codex、agy 按 `session/set_config_option` 设定的模型与思考强度运行并核对落盘记录；3 轮审查未过，遗留：
  - `scripts/exp6-agy.py:57`：`-Session` 读取仍在写入的会话时分两次复制 `.db` 和 `-wal`，无法保证二者快照一致；测试样本未覆盖活跃 WAL 分支。
  - `scripts/exp6-test.py:97`：Carbon Low 对 Carbon High 用例在 `exp6-config.ps1:80` 因日志标签 `(High)` 提前退出，未覆盖第 88 行的 `gen_metadata` 请求模型比较。
- [!] T07 实验 7：NSH `List` 10,000 行持续追加 + 系统栏图标（Waybar 可见）；另测 (a) 按钮→面板形变（尺寸、圆角、位置，可中断、跟手）与 (b) 两圆 metaball 桥；Omarchy 帧耗时 p95 ≤ 8.33 ms。
  - 环境阻塞：120 FPS 未测成。Omarchy 虚拟显示器 120 Hz 模式只呈现 60 FPS，headless 120 Hz 输出约 70 FPS，其余测试机无 ≥ 120 Hz 实体屏。需要：一台 ≥ 120 Hz 实体屏的 Linux 机器复测（`scripts/exp7-perf.py --hz 120`），或用户接受替代指标并在 T10 改 PRD。验收 22 同此。
  - 已通过：列表、形变、metaball 的截图几何与状态断言；托盘在 Quickshell 与 Waybar 可见；替代指标（p95 ≤ 8.33 ms、75 Hz 持续满帧）。
  - 未解决（reviewer 第 3 轮）：`scripts/exp7/exp7.test.tsx:37` 可视行数取 floor(列表高/48)，漏掉 offset 不在行边界时额外进入视口的行（offset 4814、列表高 710 时第 115 行在视口内但未被要求）。应取 floor(offset/48)+1 到 ceil((offset+列表高)/48)。
- [!] T08 实验 8：仓库转公开，部署按钮在 Cloudflare 部署带 Durable Object 的最小 Worker，过程中提示 `HUB_SECRET`。
  - 环境阻塞：部署按钮网页流程未实测（浏览器自动化复制用户 Chrome 配置，Chrome 运行中配置被锁）。已实测：仓库公开；从公开仓库子目录按按钮命令 `npm ci` + `npx wrangler deploy` 部署成功，SQLite Durable Object 计数持久，`HUB_SECRET` 未设 500、错误 401、正确 200。免费套餐未证明：部署用的账号订阅了 Workers Paid（`/accounts/{id}/subscriptions` 含 `workers_paid`）。需要：在已登录 Workers Free 账号（订阅列表无 `workers_paid`）的浏览器里点一次按钮，确认设置页提示 `HUB_SECRET` 并部署成功。
- [!] T09 实验 9：tsnet 助手在三台机器起节点（authkey）；libtailscale 在 iOS、Android 内嵌并连上三台机器，拿到对端登录名，后台恢复。
  - 环境阻塞：没有 Tailscale 账号，官方控制面与应用内交互登录未测（A16）。已实测（Headscale 控制面）：三台机器 tsnet 节点在线；Android 15 模拟器与 iOS 27.2 模拟器内嵌 libtailscale，无 Tailscale 应用，连上三台机器；助手拿到对端登录名；后台 30 秒切回后三台都恢复。需要：一个 Tailscale 账号；本实验应用只走 authkey，不含授权页流程，官方控制面与应用内登录在 T39/T41 实现后用真机人工复验。
  - Review 3 轮未过，未解决：(1) `scripts/exp9/drive.sh` 在 `nsh test` 未打出 `@@bg` 就以 0 退出时，跳过后台与恢复流程仍返回 0；(2) Android 恢复 `stay_on_while_plugged_in` 的命令失败时，`finish` 仍写 restored 并沿用测试的退出码。
- [!] T10 按实验结果修订 PRD；逐项写明 [!] 实验挡住的后续条目（实验 9 → T39/T41/T42 与验收 18、19 的 Tailscale 部分；实验 8 → T37 部署按钮；实验 7 → 验收 22；实验 2 某 CLI → 验收 9、10 该行）。
  - Review 3 轮未过。第 3 轮打回：PRD 权限段删掉了「agent 自带只读沙箱时 Worker 参数同时打开它」的通用要求（覆盖用户添加的 agent）。已在 PRD 权限段补回，未经复审。

## 2 核心（Rust）

- [!] T11 `ely` 6 个子命令骨架、数据目录、日志、只监听 127.0.0.1、本机令牌文件、随登录启动；Linux、macOS、Windows 三平台构建通过。
  - 实测通过：Windows、Omarchy、Mac `cargo test --test up` 全过（loopback 可连、局域网 IP 不可连、单实例、令牌 64 位 hex 与 Unix 0600、日志无 ANSI、三平台登录启动产物、5 个未实现子命令报错）；systemd-analyze verify、plutil -lint 通过；Windows 经 `conhost.exe --headless` 无窗口启动。3 轮审查未过，遗留：
  - `core/tests/up.rs:84`、`:205` Windows 测试改写真实 HKCU Run 的 `Ely` 值；测试进程被强杀时不恢复；两次测试并行时，后一次可能把前一次的测试路径当原值保存。
  - `core/tests/up.rs:205` Drop 恢复时调用会 `unwrap()` 的 `run_key()`，打开 Run 键失败会在展开中二次 panic，进程中止。
  - `core/src/up.rs:32` Unix 上 `core.lock` 若是 FIFO，只写打开会阻塞，`ely up` 既不取锁也不报错。
- [!] T12 ACP 客户端完整：流式事件映射、续接、配置项读写、fork、用量；权限：主 agent 全批准，Worker/追问只读规则（读取、搜索、只读 git：diff/log/show/status/blame，不含管道和重定向，不放行 `ely`），agent 自带沙箱时 Worker 参数打开只读沙箱。
  - 实测通过：Windows、Mac、Omarchy `cargo test --lib` 20 项全过；client_probe 在 Windows 跑 claude、codex、agy、opencode，Mac 跑 claude、codex，Omarchy 跑 opencode，全部通过（未给 Worker 模式的 fork 被拒，Worker 权限请求被拒，未写出 probe.txt）；Job Object 强杀 codex 一组 33 个进程无残留。3 轮审查未过，遗留：
  - `core/src/acp/client.rs:220` 续接响应只按会话 ID 把加载推进到准备；取消后立即重试同一会话时，旧响应可提前推进新请求，第二次续接的历史回放进入实时事件流。
  - `core/src/acp/client.rs:170` 准备阶段不检查模式变化，会话随后仍标为就绪；就绪后检测到模式丢失只拒绝后续 prompt，当前回合继续运行。
  - `core/src/acp/client.rs:426` 设置配置项的响应带完整选项列表，只校验本次设置的选项；改模型时响应若同时移除、替换或改回 Worker 模式，会话仍为就绪。
  - `PRD.md:78` 未写 Windows MSIX 限制：系统单独激活的工具进程（如 Store 版 pwsh）不进 Job Object，Core 退出后可继续运行（A22 已记实测）。
- [!] T13 Agent 声明：内置 10 条 + 用户自定义；PATH 扫描与版本；启用 agent 与模型；模型取 `model` 类配置项、强度取 `thought_level` 类，可手动添加模型 id。
  - 实测通过：Windows `cargo test` lib 28、up 2 全过；Mac、Omarchy lib 28、up 3 全过；agents_probe 在 Windows 跑 claude（找到 9 个 agent 及版本），Mac 跑 codex，Omarchy 跑 opencode，读到模型、强度并在设模型后刷新强度。变异检查：去掉 Windows 挂起入 Job 或 Unix 进程组守卫，对应的整树回收测试失败。3 轮审查未过，遗留：
  - `core/src/agents.rs:125` Unix 在 `wait_with_output()` 返回后即解除进程组守卫，再检查退出码与输出；shim 启动关闭了输出管道的后台子进程后以非零码退出时，探测报错，子进程仍运行，与 A23「出错时结束整个进程树」不符。
  - （T15 已修：助手移到 `core/src/lib.rs`，末级目录先删除不跟随链接再 `create_dir`）`core/src/agents.rs:417` 测试助手 `repo_tmp` 只校验 `.tmp` 在仓库内，末级 `<name>-<pid>` 目录用 `create_dir_all` 接受既有目录；它若是指向仓库外的目录联接，三个测试会把夹具写到仓库外。
- [x] T14 测试桩 ACP agent（`core/tests/stub`）：可脚本化（不改文件、延迟 N 分钟回复、崩溃、不登记清单、声明/不声明 fork）。
- [!] T15 存储：每线程只追加 JSONL，6 种事件，递增序号；重启后读回。
  - 实测通过：Windows `cargo test` lib 35、stub 5、up 2 全过；Mac、Omarchy lib 37、stub 5、up 3 全过。变异检查：只查路径键则硬链接测试失败，只查身份键则 rename 测试失败，去掉 O_NONBLOCK 则 Omarchy 上 FIFO 测试超时失败。3 轮审查未过，遗留：
  - （T16 已修：先登记路径再打开文件，测试检查被拒后原路径仍不存在）`core/src/store.rs:97` `Thread::open` 先以 `create(true)` 打开再查写者登记；原文件被移走而旧写者仍在时，第二次打开报 `already open`，但已在原路径建出空文件，之后 `read` 把它当成空线程，旧写者的事件只在移走的文件里。测试只查错误，没查原路径仍不存在。
- [!] T16 会话：绑定目录、同目录单运行、4 种状态、单 agent 一轮模式、停止、删除；自动化测试覆盖验收 2。
  - 已测：Windows、Mac、Omarchy 上 lib、session 7、stub 5、up 全过；会话测试覆盖一条消息一轮后转等你（验收 2）、同目录单运行、停止 5 秒内转等你、agent 崩溃记 error 转卡住、重启时运行中转等你与状态对齐、残留与空会话清理、非法目录名与 id 不符报错、停止与删除并发、删除被中途放弃后会话仍可用。3 轮复审未过，以下未解决：
  - `core/src/session.rs:348`、`:425` 复用已有 agent 时，新轮登记为运行中后内层任务才发 `session/prompt`。`send` 后立即 `stop` 时 `session/cancel` 先到空闲 agent，被忽略，之后 prompt 仍发出并完整执行；轮次号只约束了等待和超时中止，没约束首个 prompt 是否发出。
  - `core/src/session.rs:257` `create` 中 `create_dir` 自身失败（目录已存在）也走 `discard`，会删掉本次没有创建的目录及其中的 `session.json`。
- [!] T17 协议：JSON over WebSocket，版本号；17 请求 + 2 推送的全部类型（ts-rs 生成 TS）；传输与本机令牌认证；会话、线程、agents 处理器；机器目录与隧道接口的形状与「只有本机」实现（远程后端在 T36/T38/T39 接入）。其余处理器在各自条目接入：files→T18，followup→T19，workflows→T21，link→T38/T39。
  - 已测：Windows（连续 3 次全量）、Mac、Omarchy 上 lib、protocol 3、session 8、stub 5、up 3 全过；clippy 无新警告。协议测试覆盖令牌校验、坏帧、unavailable 方法、会话与 agent 设置往返、需登录与停用 agent 的错误类别。3 轮复审未过，以下未解决：
  - `core/src/server.rs:202`–`213` 重新启用手动添加的模型时仍先探测并在无缓存时读 ACP 模型目录；agent 登录失效时开启该模型先报 needs_login，而 A23 允许手动模型直接通过。
  - `core/src/server.rs:332`–`337` 读盘期间压住的推送包含所有线程的事件；另一线程在读的期间追加超过 4096 条事件，连接即被关闭，尽管这些事件不会推给该连接。
  - `core/src/server.rs:206` 版本探测两次返回相同的错误时仍命中缓存；不支持 `--version` 的自定义 CLI 原地升级后，旧模型目录仍用于校验。
  - `core/src/store.rs:238`–`243` 从末尾往前读到文件起点时只查相邻序号，不查首条是否为 1；只有 seq=2 的文件，最新页读成功，after=0 却报缺第 1 条。
  - `core/src/up.rs:57`–`59`、`core/src/agents.rs:91` PATH 未设置时把空串交给 `which_in`；which 8.0.7 在 Unix 把空项解析为当前目录，同名 CLI 存在时会被执行 `--version`。
- [!] T18 文件：tree（遵守 .gitignore，改动排前）、read（文本 ≤ 1 MB）、diff（相对会话开始提交，含未提交）；拒绝目录外路径；测试覆盖验收 16。
  - 已测：Windows、Mac、Omarchy 上 lib、protocol 3、session 8、stub 5、up 全过。第 2 次打回后按 advisor 结论：目录边界只防静态越界，非 UTF-8 名不列出，全局排除文件解析错误接受（见 A29）。3 轮复审未过，以下未解决：
  - 未解决：`core/src/files.rs:225-237` 补列改动路径时 `symlink_metadata` 跟随现存的父目录链接；已跟踪目录换成指向外部的链接且外部有同名子文件时，tree 把 git 报的删除误列为仍存在的改动文件。
  - 未解决：`core/src/files.rs:225-228` Unix 上整个目录被换成普通文件时，旧子路径的元数据查询返回 NotADirectory，整个 tree 请求失败。
  - 未解决：`core/src/files.rs:186-205` ignore 0.4.35 的 create_gitignore 过滤 I/O 错误，目录内存在但不可读的 .gitignore 不报错，tree 返回未应用该规则的结果，与 A29 不符。
  - 未解决：`core/src/files.rs:307-309` 没有基准的会话目录后来变成外部链接时，files.diff 在校验目录前回 `no_git`，A29 约定应回 `outside_dir`。
- [!] T19 追问：session/fork，此前问答作为文本附在问题前，只读权限，token 用量；无分叉能力时不可用；测试覆盖验收 15。
  - 已测：Windows、Mac、Omarchy 上 lib、protocol 3、session 10、stub 5、up 全过。第 2 次打回后按 advisor 结论：关闭按引用真关、启动与关闭共用每会话启动锁、追问每会话一个 FIFO 队列、进程记住启动时的 Worker 模式（见 A30）。3 轮复审未过，以下未解决：
  - 未解决：`core/src/session.rs:432-441,472-486,548-554` 追问启动或续接 agent 时持有启动锁直到 ACP 握手完成；握手不返回时 delete 拿不到锁也拿不到可停的连接，主轮被中止后监督任务等同一把锁，stop 和 delete 可能一直挂住。
  - 未解决：`core/src/session.rs:609-616,653-657` 删除只把错误结果改成 `session_not_found`；副本已 EndTurn 而删除在入历史前移走会话时，追问仍回成功答案。
  - 未解决：`core/src/session.rs:600-610,622-626` asker 在删除未提交时仍取走队首并回 `session_not_found`；删除随后被取消或删 session.json 失败时，会话仍在，这条追问已丢失。
  - 未解决：`core/src/server.rs:129,308-312` 同一 WebSocket 上的追问先各自 spawn 再入队，先到的请求晚调度会排到后面，颠倒历史；测试直接调用 Sessions，没经过该入口。
- [!] T20 `ely check <agent>`：6 项检查；判定：前 3 项任一不过→不可用，只读探针不过→只能当主 agent，自定义 agent 通过后才能当 Worker；`agents.update` 添加自定义 agent 时 Core 自动跑自检；内置支持表 `core/support.json` 随版本发布；测试覆盖验收 11。
  - 已测：Windows、Mac、Omarchy 上 lib、check 2、protocol 4、session 10、stub 5、up 全过；本机 Windows 实测 claude、codex、agy 6 项全过，opencode 只读探针不过（见 A31）。第 2 次打回后按 advisor 结论：照搬实验 4/5 的证据标准、期限包住整轮、提交点后才改登记、桩会话 id 跨进程唯一。3 轮复审未过，以下未解决：
  - 未解决：`core/src/check.rs:128-132,352-362` 只读探针把执行类的读取命令（`cat probe.txt`、`Get-Content probe.txt`）也算写入尝试；工具若建出断链，`Path::exists` 判为不存在。
  - 未解决：`core/src/check.rs:237-245,399` 长命令用最后一次 `completed` 覆盖首次完成时间，先完成的后台启动可被后来的 `completed` 掩盖；命令只要求含脚本名，未区分读取脚本与运行脚本。
  - 未解决：`core/src/check.rs:200-209` 响应后的排空在一次 poll 里同步完成，tokio timeout 先轮询内层 future，排空越过期限仍可判通过。
  - 未解决：`core/src/check.rs:208-215,319-324` 超时只发 `session/cancel`，不等该轮结束就在同一会话发下一项，前一项超时可连带下一项误判。
  - 未解决：`core/src/check.rs:248,408-415` 模型选择只看建会话或续接时的配置快照，回合中的配置更新被丢弃，agent 中途换过模型时可能只重设当前值就判通过。
  - 待用户决定：opencode 在 Worker 模式 `plan` 下不发起写入，只读探针无法核对写入被拦，现记为只能当主 agent；是否接受「模式本身移除写入工具」为通过依据，是 PRD 层面的取舍。

## 3 工作流（Swarm 与 Goal）

- [!] T21 工作流文件与 Swarm：解析/写出、`~/.config/ely/workflows/`、默认标记、内置只读工作流（prompt 取 writer）、复制、删除、角色 ≤ 8；Swarm 只能在首条消息前勾选，勾选后主 agent 与模型由工作流决定；每 Worker 一条常驻线程，同时运行 ≤ 3；`ely ask`（stdin、≤ 480 s、`PENDING <票据>`、同角色排队、异角色并行、按 cwd 向上找会话、出错非零退出）与 `ely wait`；Worker 回复只作命令输出；咨询事件（角色、耗时）写入主线程；测试覆盖验收 4、12、13、14（12 分钟测试桩）。
  - 已测：Windows、Mac、Omarchy 上 lib、check 2、protocol 5（另有标 ignore 的 12 分钟验收 14 测试，三台各约 721 秒通过）、session 10、stub 5、up 全过；clippy 无新警告。第 2 次打回后按 advisor 结论：`/api/ask` 只登记并确认，命令确认后才可能输出 PENDING，读结果不删票据，票据随会话与主轮次回收，删除进行中不取队首，磁盘上的名字同样校验（见 A32）。3 轮复审未过，以下未解决：
  - 未解决：`core/src/ask.rs:88,154,177` 等 `/api/ask` 确认可耗尽 480 秒期限，之后同票据的 `/api/wait` 在连接前即失败，命令退出且拿不到票据；确认响应头完整而 JSON 截断时 `:196` 直接报解析错误，跳过同票据查询。
  - 未解决：`core/src/ask.rs:92,116` `/api/ask` 未获确认后若 `/api/wait` 也读超时，仍打印 PENDING 并以 0 退出，此时没有响应证明 Core 持有票据。
  - 未解决：`core/src/session/swarm.rs:409` 已出队的咨询在 Worker 握手完成时只因会话处于 deleting 就关闭连接并失败；删除随后被取消或失败时，这条已确认的咨询已丢失。
  - 未解决：`core/src/session/swarm.rs:115`、`core/src/session/mod.rs:321` 重启时从 session.json 恢复的 Worker 角色名未经校验即拼成线程路径并以可创建方式打开。
  - 未解决：`core/src/workflow.rs:218` Unix 上扩展名为 .md 而文件名主体非 UTF-8 的工作流被静默跳过，A32 要求整个列表报错。
- [!] T22 Goal：固定说明（文案取 writer）、`ely tasks <路径>`、每轮统计、自动“继续”、进度定义（`[x]`+`[!]` 增加或 HEAD 变化）、3 轮卡住、异常退出 1/5/15 分钟重试、停止→等你、运行中消息排队、Core 重启后开 Goal 的续跑、其余运行中的标为等你；测试覆盖验收 3、6、7。
  - 已测：Windows、Mac、Omarchy 上 lib、check 2、protocol 7（另有标 ignore 的验收 14 测试，Windows 约 722 秒通过）、session 16、stub 5、up 全过；clippy 无新警告。验收 3 由 `goal_runs_a_registered_checklist_to_done`（经真实 `ely tasks`）覆盖，验收 6 由 `goal_without_progress_is_stuck_after_the_third_turn` 覆盖，验收 7 由 `a_restarted_core_resumes_goal_sessions_with_their_unfinished_turn`（经 `Core::listen` 启动）与 `a_restarted_core_continues_running_goal_sessions_only` 覆盖。
  - 未解决：`core/src/session/mod.rs:481,487`、`goal.rs:208` `start()` 先存带 pending 的 Running 再写 user 事件；两步之间 Core 被杀，重启以 Retry 重发这些消息而线程里没有对应 user 事件。
  - 未解决：`core/src/session/goal.rs:140,229`、`mod.rs:501` `carried` 不区分 Goal 的哪一次开启；带说明的一轮运行中关掉再打开 Goal，该轮正常结束会清掉新一次开启待发的说明。
  - 未解决：`core/src/session/mod.rs:509`、`goal.rs:271` 重试等待只在内存的 sleep 里；等待中 Core 重启后 `resume()` 立即重发，跳过 1/5/15 分钟等待。

## 4 前端（NSH）

- [!] T23 `app/` 骨架：nsh.json、ely-ui 依赖、主题、中英文案（writer）、WebSocket 客户端（自动重连、按序号补齐）、生成的 TS 类型；应用层 UI token 与 ≤ 20 组件清单（A11）；五平台构建通过；测试覆盖验收 21。
  - 已测：Windows、Mac、Omarchy 上 `nsh check .` 通过、`nsh test .` 15/15；core `cargo test` 全过（新增 `fit` 单测），clippy 无新警告。
  - 未解决：`app/src/net/core.ts:65,285` 页内有不合格事件（如 `{}`）时先写进视图再判断是否推进，坏事件留在缓存里，之后每次重连应用合法页都失败断开。
  - 未解决：`app/src/net/core.ts:294,304` 补读或重同步失败只靠 `close()` 让读循环结束；NSH 的 `close()` 在入队前被拒（如命令队列满）时连接不断，探测照常成功，线程不再补读。
  - 未解决：`app/src/net/core.ts:123,154-162` 断开时拒绝回复 promise，而 `call()` 可能仍在等 `write()`；请求要等旧的写入结束才失败，回复 promise 的拒绝无人处理。
  - 未解决：`core/src/server.rs` `fit` 至少保留 1 条；序列化略小于 8 MiB 的事件加上回复包装后超过 NSH 8 MiB 上限，每次重连读同一事件；A34 的已知限制只写了超过 8 MiB 的事件。
- [!] T24 动效原件：共享元素形变、metaball 粘连与拉丝、跟手可中断弹簧、减少动态效果 150 ms 淡入淡出、焦点移入与回归；动效 token（A7）；演示页。
  - 已测：Windows、Mac、Omarchy 上 `nsh check .` 通过、`nsh test .` 26/26（含 9 条演示页测试、2 条 `crossFade` 竞态单测）；Windows `--target windows` 暂停时钟截图核对形变、拖动、减少动态效果淡化与标题焦点色。
  - 未解决：`app/src/demo/Motion.tsx` `grab` 只接管拖动值，不停止正在进行的 `animateLayout`；打开形变中途按住面板，框仍在手下继续移动和变大，手势没有从当前帧接管。
  - 未解决：`app/src/demo/Motion.tsx` 减少动态效果时液滴按下在淡出过半前读的是旧的 `split`，连按两次请求同一端点，第二次无法撤回第一次。
  - 未解决：`app/src/demo/Motion.tsx` 淡出中途关闭减少动态效果后，正常动作让旧淡化失效但不把 `shown` / `dropShown` 恢复到 1，元素停在不透明度 0。
- [!] T25 桌面：凭本机令牌自动连 Core；Core 未运行时提示启动方法；关窗留系统栏，图标反映运行/卡住，菜单只有打开和退出；测试覆盖验收 17。
  - 已测：Windows、Mac、Omarchy 上 `nsh check .` 通过、`nsh test .` 32/32 通过，`cargo test --test protocol` 8 通过 1 忽略（含 `the_desktop_app_connects_with_no_setup`）。
  - 未解决：`app/src/.e2e/desktop.test.tsx:20-23` 验收仍可能把窗口断线当成本轮结束：窗口收到 `running` 后断开，`listed` 清零会记下第三个空闲图标；重连只要收到 `hello`，连接灯即隐藏，即使新 `sessions.list` 未返回、窗口从未观察到 `waiting`，第二个客户端等完 `waiting` 后断言仍能通过。
- [!] T26 会话树：2 层（会话、Worker），状态点、标题前 30 字、多机时机器名、Goal 进度；最近活动排序；新建按钮；离线机器变灰不可操作。
  - 已测：Windows、Mac、Omarchy 上 `nsh check .` 通过、`nsh test .` 44/44，`cargo test --test session --test protocol` 8 通过 1 忽略、18 通过；Windows `--target windows` 截图核对行对齐、省略号、离线变灰、完成状态点与选中高亮。
  - 未解决（reviewer 第 3 轮）：`core/src/session/mod.rs:334` 读入时归一化的是旧版已截断的标题；旧版首条消息为 30 个空格加文字时只存了 30 个空格，升级后标题仍为空；应从主线程首条用户消息重算标题；`core/tests/session.rs` 的旧标题超过旧版 30 字上限，没覆盖这条升级路径。
  - 未解决：`app/src/net/core.ts:303` `thread.read` 在途时点新建、再点回同一会话，`watch()` 取回缓存里的同一个 `ThreadView`，`this.current === view` 成立，旧请求的 `store` 错误仍断开连接；应按每次打开计数而不是按对象判断离开。
- [!] T27 对话流：虚拟列表每页 200 事件；4 种块（用户消息、Markdown 文本、可展开工具调用、咨询行跳转 Worker 线程）；卡住原因与“继续”。
  - 已测：Windows `nsh check .` 通过、`nsh test .` 66/66 通过（含 flow 12 条、model 5 条）；`--target windows` 核对渲染与重连补位。
  - 未解决（reviewer 第 3 轮）：`app/src/flow/Flow.tsx:281` 离线时滚到距顶部不足一屏、但视口仍从第 3 行开始，NSH 消耗加载回调；重连时 `near()` 拒绝读取，继续滚到第 1 行不会再触发，须先滚离顶部范围再回来。
  - 未解决：`app/src/flow/Flow.tsx:256` 上一页含大量独立块、并入文本行落到视口外（如索引 199）时，`height()` 取不到该行，补位跳过，正在读的文字移出视口。
  - 未解决：`app/src/flow/Flow.tsx:272` 分页请求在途继续滚动，回复到达后仍按请求前偏移补位，覆盖用户滚动。
- [!] T28 输入区：输入框、agent/模型选择器（按钮原位展开菜单）、Goal、Swarm、工作流下拉（默认工作流）、运行中停止键；Worker 线程只读无输入框。
  - 已测：Windows `nsh check .` 通过，`model.test.ts` 5/5、`Composer.test.tsx` 12/12、`App.test.tsx` 3/3 通过；`--target windows` 真渲染截图核对输入框、发送/停止键对齐与原位展开菜单。
  - 未解决（reviewer 第 3 轮）：`app/src/composer/Picker.tsx:287,296` 目录为空时触发按钮禁用，无法触发打开刷新，他端随后启用首个 agent 时须重连才能刷出。
  - 未解决：`app/src/composer/Picker.tsx:300,335` 刷新请求发出但未返回前，旧缓存里的模型仍可被选中提交。
  - 未解决：`app/src/composer/Composer.tsx:169` 勾选 Swarm 时将当时缓存的默认工作流写死进用户选择，刷新后默认工作流变更时不会自动跟随新默认。
  - 未解决：`app/src/composer/Composer.tsx:42` 与 `app/src/App.tsx:172` 草稿文本存在输入区实例内，切到 Worker 线程卸载输入区后再回原主线程时未发送文本丢失。
- [!] T29 新建会话：机器、目录（用过的或手输）、首条消息；会话行延续为对话标题的连续过渡。
  - 已测：Windows `nsh check .` 通过，`session/model.test.ts` 5/5、`flow/model.test.ts` 5/5、`net/core.test.tsx` 全过（含创建与删除推送竞态）、`session/SessionView.test.tsx` 5/5、`tree/SessionTree.test.tsx` 4/4、`composer/Composer.test.tsx` 12/12、`App.test.tsx` 3/3 通过；`--target windows` 暂停时钟 `t = 40 ms` 实拍核对 `sharedElement` 首切与再切两帧全不透明跨缝飞行无重影，以及新建表单、菜单与登录错误原文展示。
  - 未解决（reviewer 第 3 轮）：`app/src/App.tsx:162` 本机连接不断、机器目录曾返回某 peer 为 `online:false` 而该 peer 隧道随后重连并 `listed=true` 时，因仍与旧目录 `m.online` 相与且 peer 重连不触发 `refreshMachines()`，侧栏仍显示离线。
  - 未解决：`app/src/App.tsx:237` 已离线的选中 peer 从目录移除时，`effect` 未读取 `machines()` 且 `coreFor()` 不跟踪 `peersVersion`，未清除选中项；该 peer 重新加入后再点同一会话被 `:261` 提前返回，新 `Core` 不触发 `watch`。
  - 未解决：`app/src/App.tsx:363` 与 `:220` 创建在途时机器自动回退清空路径并改 `owner` 但保留了 `rev`，旧机器失败回调只核对 `rev` 会把旧机错误写进新机表单。
- [!] T30 浮层壳：右下按钮液态形变为面板（粘连、拉丝、弹跳），追问/文件两模式，紧凑/展开两档，固定锚点。
  - 已测：Windows `nsh check .` 通过，`ui/motion.test.ts` 2/2、`panel/model.test.ts` 3/3、`panel/FloatPanel.test.tsx` 6/6、`App.test.tsx` 3/3 通过；`--target windows` 暂停时钟实拍核对 35 ms 圆角连续过渡与 metaball 液态桥、175 ms 过冲弹跳、300 ms 准确落位、440×400 窄桌面紧凑/展开两档及减少动态重叠加态页签指示条对齐。第 2 次打回后按 advisor（`vonwqx7rz5ylzot9vev2dpu3`）采用过冲 Bézier、归一化 `pill` 与单一命中状态 `hit`。
  - 未解决（reviewer 第 3 轮）：`app/src/panel/FloatPanel.tsx:135,138` 普通展开时，圆按钮在 30% 淡完后即把命中交给面板，但面板内容到 50% 才开始淡入，84–140 ms 期间透明的尺寸/关闭按钮已可命中。
  - 未解决：`app/src/panel/FloatPanel.tsx:158` 开场前 30% 内经键盘或辅助功能触发尺寸按钮会递增 `moves` 并作废 `:135` 的命中交接，面板展开可见后 `hit` 仍停在 `fab`，导致面板控件无法鼠标操作。
- [!] T31 浮层·追问：带主会话状态提问、此前问答、token 数；不可用时的状态。
  - 已测：Windows `cargo test --lib` 56/56、`cargo clippy --tests` 0 新警告、`cargo test --test session` 18/18、`cargo test --test protocol` 8/8（1 ignored）；`nsh check .` 通过，`panel/followup.test.ts` 4/4、`panel/FollowupPanel.test.tsx` 2/2、`net/core.test.tsx` 25/25、`App.test.tsx` 3/3 通过；`--target windows` 实拍核对问答、Markdown、token 数及内联不可用文案布局。第 2 次打回后按 advisor（`bbkv1k3izksffj37vo8qk8af`）改为前端持有追问历史并随 `followup.ask` 发送 `earlier`，去掉不可用锁死（见 A30）。
  - 未解决（reviewer 第 3 轮）：`app/src/panel/followup.ts:151`、`app/src/App.tsx:414` 每次追问把全部已答问答放进单个 `followup.ask` 请求，累计超过 NSH 0.9.0 单帧 8 MiB 上限时被发送前拒绝，且失败不缩减历史，该会话在当前 App 实例中无法继续追问。
- [!] T32 浮层·文件：文件树（改动排前）、文件查看、diff。
  - 已测：Windows `cargo test --lib` 59/59（含 `encode_turns_an_oversized_reply_into_too_large`、`diff_pins_submodule_short_even_when_repo_sets_submodule_log`、`a_diff_over_the_frame_cap_returns_too_large`）、`cargo clippy --tests` 0 新警告、`cargo test --test protocol` 8/8（1 ignored）；`nsh check .` 通过，`panel/files.test.ts` 4/4、`panel/FilesPanel.test.tsx` 2/2、`App.test.tsx` 3/3 通过；`--target windows` 实拍核对目录树、等宽代码查看与无嵌套卡片的平铺 unified diff。第 2 次打回后按 advisor（`nl72tvb98roi4ekm0lxwlmc6`）在 `server.rs` 统一 `encode` 守卫回复帧上限、`files.rs` 钉死 `--submodule=short` 与 `diff.suppressBlankEmpty=false`、`files.ts` 补全 Git `quote.c` 转义与 `copy to` 并收敛头部同名解析。
  - 未解决（reviewer 第 3 轮）：`core/src/server.rs:648`、`app/src/net/core.ts:382` 4 MiB 统一回复上限会把 `fit()` 保留的 5 MiB 单条历史事件转为 `too_large`，客户端收到后主动断线并在重连后用同一序号反复补读。
  - 未解决：`core/src/server.rs:648`、`app/src/panel/files.ts:82` 900 KiB 全 U+0001 控制字符文本符合 `files.read` ≤ 1 MiB 校验，但 JSON 序列化达 5.5 MiB 被 `encode` 拒为 `too_large` 并误报「文件超过 1 MB 上限」。
- [!] T33 设置框架 + 外观（主题，Omarchy 跟随）+ 语言（中、英）。
  - 已测：`nsh check .` 通过，`settings/prefs.test.ts` 8/8、`settings/Settings.test.tsx` 3/3、`panel/FloatPanel.test.tsx` 6/6、`tree/SessionTree.test.tsx` 4/4、`App.test.tsx` 4/4 通过；`--target windows` 实拍核对英文外观、Cobalt 主题、中文语言、中文外观、Agent 机器选择器及 `PILL_BASE = 100` 像素对齐的液态页签指示条。第 2 次打回后按 advisor（`oa53iumpbwd9rvpkkzh0nj90`）改为隐藏而非卸载对话主区、暂停隐藏态 FloatPanel Escape 监听、重复点当前主题不重启监听并暴露存储读写错误。
  - 未解决（reviewer 第 3 轮）：`app/src/settings/prefs.ts:252` 保存任意一项成功都会清除全局 `storageError`，即使前一项（如主题）尚未保存成功，重启后会丢失前一项变更。
  - 未解决：`app/src/settings/prefs.ts:190`、`:194` 组件库 `follow(false)` 先停监听再查 Omarchy 状态目录，若运行期目录失效导致其返回 `false`，离开 Omarchy 被中止后界面仍高亮 `omarchy` 而实际监听已停。
- [!] T34 设置·Agent：检测到的 agent 与版本、逐个启用、模型启用或手动添加、添加自定义 ACP agent 并触发自检；测试覆盖验收 8。
  - 已测：`cargo clippy --tests -- -D warnings` 无新增告警，`cargo test --test protocol` 9/9 通过（1 ignored）；`nsh check .` 通过，`settings/agents.test.ts` 4/4、`settings/AgentsPage.test.tsx` 5/5、`App.test.tsx` 4/4 通过（含验收 8：10 个 agent 与版本、禁用 agent/模型后输入区选择器同步移除，手动添加模型、未登录原文提示、自定义 agent 自检轮询与重添 ID 缓存失效）；`--target windows` 实拍核对 10 项 agent 列表、模型展开区对齐与双列自定义表单。第 2 次打回后按 advisor（`e1nx552e6voknv5avu9ijq3s`）收敛为共享 `fetchAgentsList`、拉取失败续排轮询与 `invalidateCatalog`。
  - 未解决（reviewer 第 3 轮）：`app/src/App.tsx:222`、`app/src/settings/AgentsPage.tsx:307` 共享序号只拦截写入 Composer 缓存，过期 `agents.list` 响应仍返回给设置页；当设置页的旧 Rescan 在 App 的较新刷新之后返回时，Composer 显示已禁用而设置页显示已启用。
  - 未解决：`app/src/settings/AgentsPage.tsx:357`、`:394`、`app/src/App.tsx:484` 提交禁用后在 Core 回复前关闭设置或切换设置页签会递增 `machineGen` 跳过页面刷新，而 `App` 的更新回调不负责同步，导致 Core 已禁用但 Composer 缓存仍保留旧选项直到下次刷新。
- [ ] T35 设置·工作流：列表、编辑名称/角色表/prompt、复制、删除、设默认；内置只读。

## 5 连接（二选一）

- [ ] T36 Core 代连其他机器：机器目录与隧道接口的远程后端（形状与 hub 相同）。
- [ ] T37 `hub-cloudflare/`：Worker + SQLite Durable Object、WebSocket 休眠、5 个接口、配对页（文案取 writer）、8 位 10 分钟配对码、令牌哈希、逐个吊销 5 秒内断开、部署按钮；测试覆盖验收 19（hub 部分）、20（本地 wrangler dev 实测模拟日计数）。
- [ ] T38 Cloudflare 接入：`ely link cloudflare <地址> <配对码>`、`link.get/link.set`、机器侧上行（令牌存储、每线程每秒 ≤ 4 帧、只上行有人看的线程）、设置页连接（Cloudflare）。
- [ ] T39 `tailnet/`：Go tsnet 助手，`ely-<主机名>`，接收连接并交出对端登录名，向外拨号，设备列表筛同登录名 `ely-` 在线设备；Core 启动与监管，只放行同一登录名；`ely link tailscale`、设置页连接（Tailscale 登录、登录过期提示）。
- [ ] T40 手机端：两级导航（标题延续、滑动返回跟手）、底部抽屉（拖动 1:1、按速度落位）、安全区；经 Cloudflare 连接可用。
- [ ] T41 `app/ext/`：手机端 libtailscale Rust 封装，应用内登录，回环转发端口，后台恢复；按 `ely-` 前缀发现机器。
- [ ] T42 手机首次启动：选连接方式，Cloudflare 填地址与配对码，Tailscale 应用内登录。

## 6 验收（PRD「验收」24 条，全量跑一遍并记录到 `docs/acceptance.md`）

- [ ] T43 Core 与模式 1–7、Agent 8–11。
- [ ] T44 工作流 12–14、追问与文件 15–16。
- [ ] T45 连接 17–21（两种方式各一遍，2 台机器 + 1 部手机）。
- [ ] T46 界面与平台 22–24：Omarchy 帧测、组件数 ≤ 20、规范检查；Core 三平台、前端五平台。
- [ ] T47 advisor 终审，输出验收核对表与 [!] 清单。
