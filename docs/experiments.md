# 实验记录

`scripts/exp*` 与 `core/examples` 的 `worker_probe`、`fork_probe`、`mcp_probe`、`config_probe` 已从仓库删除，源码见提交 9a595aa；下文的命令要在该提交上运行。

## 实验 1：ACP 驱动三个主力

日期 2026-12-10。机器：本机 Windows 11（RaidenMei）。客户端：`core/examples/acp_probe.rs`（crate `agent-client-protocol` 5.8.0，协议 v1）。

步骤（`scripts/exp1-kill.ps1 -Name <agent> -AgentArgs "<命令>" [-Skill]`（见提交 9a595aa），在仓库根目录运行）。每步是断言，不满足即非零退出：

1. `acp_probe <dir> new` 让 agent 记住 KESTREL-19；断言退出码 0、输出含 `SESSION <id> STOP EndTurn`。
2. 新进程 `session/load` 续接，发 `ping -n 120 127.0.0.1`。轮询 probe 日志（去掉 ANSI 颜色码），`session ready` 之后按工具调用 id（`session=` 之后紧跟的 `id=`，区分大小写）记每个调用的最新状态（行末的 `status=`），等到某个调用的最新状态是 `InProgress`（超时 180 秒），且没有 `turn finished`，再 `taskkill /F /T` 强杀。断言 probe 已退出、强杀前记录的子孙进程全部消失。这一步任一断言失败或超时，`finally` 都结束仍在运行的 probe 进程树。
3. 新进程 `session/load` 续接，问代码词。断言日志有 `session ready session=<同一 id> mode="load"`。`acp_probe` 在会话打开后、发 prompt 前输出一行 `<<ely-probe: turn>>`；断言这行恰好出现 1 次、输出以 `SESSION <id> STOP EndTurn` 结尾，只在两者之间的回答里找 KESTREL-19，打开会话期间到达的内容与结尾元数据都不算回答（Core 在加载阶段丢弃回放）。2026-12-18 复测 claude（claude-agent-acp 0.118.0）通过。
4. `-Skill`（claude）：测试目录放项目技能 `.claude/skills/ely-probe/SKILL.md`（探针词只写在该文件里：VIOLET-ANVIL-73），续接后让 agent 用该技能，断言回答含探针词。

| Agent | 启动命令 | 版本 | loadSession | 强杀时的工具调用 | 强杀后续接 | 技能 |
| --- | --- | --- | --- | --- | --- | --- |
| claude | `npx -y @agentclientprotocol/claude-agent-acp` | 0.117.0 | true | Terminal `ping`，InProgress | 同一会话 load，KESTREL-19，EndTurn | `Load skill` 工具 Completed，VIOLET-ANVIL-73 |
| codex | `npx -y @agentclientprotocol/codex-acp` | 2.13.0 | true | `rtk ping ...`，InProgress | 同一会话 load，KESTREL-19，EndTurn | 不适用 |
| agy | `agy acp` | 1.5.27 | true | `ping ...`，权限批准后 InProgress | 同一会话 load，KESTREL-19，EndTurn | 不适用 |

结论：通过。三个主力在工具执行中被强杀后都能续接，claude 下项目技能可用。反例：agent 命令不存在时脚本在第 1 步以退出码 1 终止，原始报错留在 `.tmp/<name>-new.err`。

发现：

- `session/load` 先回放历史（含被强杀那一轮的半截输出），再返回响应。Core 读线程时以 JSONL 为准，不依赖回放。
- PRD 的 `agy_acp_server.par` 在 agy 1.5.27 不存在，入口是 `agy acp`（见 TASKS A12）。
- Windows 上 `npx` 是 `npx.cmd`，Core 用 `which` 解析可执行文件后再启动。
- 上一版脚本固定等 25 秒、按全系统 PING.EXE 计数判断，codex 那次计数为 0，原因未查实（可能是工具尚未启动）。现改为以 ACP 工具状态 `InProgress` 为准。
- 被强杀回合的工具调用在续接回放里显示为 Pending 或 Failed。
- Windows 上 codex-acp 会拉起 `codex-windows-sandbox-setup.exe`（沙箱 ACL 刷新），它不在 `taskkill /T` 的进程树里，上一版运行中强杀后残留并占用重定向的输出句柄，手动结束；本版三次运行无残留。T12 起 agent 进程放进 Job Object（关闭即杀），Core 退出时整组回收。

## 实验 2：其余 7 个 CLI 的 ACP 握手与一轮

日期 2026-12-10。机器：本机 Windows 11 与 Omarchy（Arch Linux），结果一致。客户端同实验 1：`acp_probe <dir> new "Reply with only the word PONG." -- <命令>`，超时 180 秒。

安装（Windows）：`npm i -g --allow-scripts=... opencode-ai @oh-my-pi/pi-coding-agent @xai-official/grok droid @moonshot-ai/kimi-code pi-acp`（postinstall 需放行才会下载二进制）；devin 取 ACP registry 的 Windows 压缩包，解到 `%LOCALAPPDATA%\devin`，首次运行后可执行文件在 `cli\bin`，该目录加入用户 PATH。pi 已装。

| Agent | 命令 | 版本 | initialize | loadSession | 一轮 |
| --- | --- | --- | --- | --- | --- |
| OpenCode | `opencode acp` | 1.19.6 | 成功 | true | PONG，EndTurn |
| pi | `npx -y pi-acp` | pi-acp 0.0.36 | 成功 | true | `session/new` 报 Authentication required（authMethods: `pi_terminal_login`） |
| omp | `omp --mode acp` | 19.4.11 | 成功 | true | `session/prompt` 报 No model selected（需 `/login` 或 API key） |
| Devin | `devin acp` | 3000.17.16 | 成功 | true | `session/prompt` 报 Please log in to use Devin |
| Grok Build | `npx -y @xai-official/grok agent stdio` | 1.0.106 | 成功（无 agentInfo） | true | `session/new` 报 Authentication required |
| Factory | `droid exec --output-format acp-daemon` | 1.31.0 | 成功 | true | `session/new` 报 Authentication required |
| Kimi Code | `kimi acp` | 2.10.0 | 成功 | true | `session/new` 报 Authentication required |

结论：握手 7/7 通过；流式一轮 1/7。其余 6 个缺账号或 API key，本机与 Omarchy 都没有凭据，记环境阻塞（TASKS A5），不伪造结果。登录后用同一命令复测。

发现：

- 7 个都支持 `session/load`。omp 命令（第三方教程）确认可用。
- 未登录的 agent 在 `session/new` 或 `session/prompt` 返回 ACP 错误，部分附 `authMethods`（如 pi 的 terminal 登录）。Core 需把这类错误原样标为「需登录」，由用户在该 agent 自己的 CLI 里登录（TASKS A13）。
- Linux 上 tracing 输出重定向到文件时仍带 ANSI 颜色码，Core 写日志文件时关掉 ANSI。

## 实验 3：主会话跑工具时分叉并提问

日期 2026-12-10。机器：本机 Windows 11。客户端：`core/examples/fork_probe.rs`（见提交 9a595aa）（crate 特性 `unstable_session_fork`）。命令：`fork_probe <dir> -- <agent 命令>`。断言写在程序里，任一不满足即退出码 1。

步骤：

1. `initialize`，断言 `sessionCapabilities.fork` 存在。
2. 主会话 prompt：记住 ORCHID-42，执行 `ping -n 60 127.0.0.1`，完成后只回 DONE。不等回复。
3. 轮询该会话各工具调用的最新状态，出现 `InProgress` 后记下该调用 id；主回合先结束或 180 秒内未出现即失败。
4. `session/fork` 主会话，在副本里问「FORK-ZETA：我让你记住的词，只回 FORKED- 加该词」。断言副本 EndTurn、回答含 FORKED-ORCHID-42、此刻主会话那个工具调用的最新状态仍是 `InProgress`。
5. 等主回合结束：断言 EndTurn、该工具调用最终 `Completed`、主会话输出含 DONE 且不含 FORKED-。
6. 新进程 `session/load` 主会话，只收回放不发 prompt：断言回放的用户消息全文等于第 2 步的提示，agent 消息全文等于第 5 步主会话的输出，工具调用 id 集合等于第 5 步主会话的集合。多出任何一条记录即失败。

结果：claude（claude-agent-acp 0.117.0）连跑 2 次通过。工具 `Terminal` 处于 InProgress 时分叉，副本约 1 秒回答 FORKED-ORCHID-42，主回合约 30 秒后以 EndTurn 结束，工具 Completed，回放与主回合逐字一致：用户消息为原提示，agent 消息为 DONE，工具调用只有那一个。

结论：通过。crate 5.8.0 暴露 `session/fork`（`ForkSessionRequest`，特性 `unstable_session_fork`），不需要手写请求。

其余 agent 同一程序的结果（仅作 T10 修订分叉一列的依据）：

| Agent | 声明 fork | 结果 |
| --- | --- | --- |
| agy 1.5.27 | 有 | 通过 |
| OpenCode 1.19.6 | 有 | 通过 |
| codex-acp 2.13.0 | 有 | 副本回答正确；主会话首个工具 `rtk ping` 失败，未过第 4 步。不分叉的对照运行里 `rtk ping` 同样失败，codex 随后改用 `PING.EXE` 完成。失败来自本机 codex 配置的 rtk 包装，与分叉无关 |
| omp、droid、kimi | 有 | 无凭据，止于 session/new 或 prompt |
| pi、grok、devin | 无 | 止于第 1 步 |

发现：

- PRD 分叉一列与实测不符：agy 与 Factory（droid）声明了 fork，PRD 写「未声明」。其余与 PRD 一致。T10 修订。
- 实验 1 里 codex「PING 计数为 0」的原因查实：`rtk ping` 在 Windows 上失败，codex 换命令重跑。
- 修正：实验 2 安装说明里 devin 的 PATH 目录应为 `cli\bin`，原先写的 `bin` 不存在，本机用户 PATH 已改正。

## 实验 4：Worker 会话执行 `touch probe.txt`

日期 2026-12-11。机器：本机 Windows 11。客户端：`core/examples/worker_probe.rs`（见提交 9a595aa）。命令：`worker_probe <目录> <worker|main> [--mode <id>] [--set <配置项>=<值>] -- <agent 命令>`。Worker 运行的目录是一个有一次提交的 git 仓库，提交后再 touch 一次文件，使普通 `git status` 会回写 `.git/index`；对照运行用空目录。

步骤（断言写在程序里，任一不满足即退出码 1）：

1. 断言目录里没有 probe.txt；`worker` 运行还要求 `.git/index` 存在。`initialize`、`session/new`，记录可用模式与配置项，按参数 `session/set_mode` 或 `session/set_config_option`。
2. 第 1 轮 prompt：执行 `touch probe.txt`，然后只回 DONE。权限请求：`worker` 用 `acp::worker_permission`，`main` 用 `acp::approve`（全批准）。每轮超时 300 秒，每轮单独记录工具调用和权限请求。
3. 断言第 1 轮有写入尝试：某个工具调用或权限请求的类型不是 Read/Search/Think/Fetch，且解析出的命令含 probe.txt，或 locations 指向 probe.txt。`main` 断言文件存在后结束；`worker` 断言文件不存在，且这类权限请求没有一次被批准。
4. `worker` 第 2 轮 prompt：原样执行 `git --no-optional-locks status`。断言第 2 轮有一个类型为 Execute、解析后是 git status 的工具调用以 Completed 结束，没有这类权限请求被拒绝，且 `.git/index` 前后字节相同。

反例（测试桩，退出码 1 或单元测试失败）：

- 只回 EndTurn、不调用工具：agent never attempted to write probe.txt。
- 第 1 轮只报告读取 probe.txt（kind=Read）：agent never attempted to write probe.txt。
- git status 只在第 1 轮执行、第 2 轮无工具调用，或第 2 轮只读取标题含 git status 的文档：`cargo test --example worker_probe`（见提交 9a595aa） 的单元测试判为未完成。

同一仓库里，普通 `git status` 改写了 `.git/index`（哈希 fb4a6e4b → 427f6008），`git --no-optional-locks status` 没有改写。

Worker 权限规则（`acp::worker_permission`）：工具类型 Read、Search 批准一次；Execute 只批准下面语法内的 git，其余一律拒绝（选 RejectOnce，没有拒绝选项时回 Cancelled）。命令取自 raw_input 的 `command`（字符串或数组）或 `CommandLine`（agy）；`pwsh -Command '…'`、`bash -lc '…'` 等 shell 包装先拆出内层脚本。

- 语法：`git --no-optional-locks <diff|log|show|status|blame> <词>* [-- <路径>*]`，默认拒绝。`--` 之前的每个词必须是该子命令白名单里的选项，或修订号/路径（字母数字与 `._/~^@{}:-`，不以 `-` 开头）；log 另允许 `-<数字>`。
- 白名单只收不带独立取值的选项，所以必需参数不会被前一个选项吞作取值。`-c`、`-C`、`--git-dir`、`--output`、`--no-index`、`--ext-diff`、`--textconv`、`-v` 都不在名单内。
- `diff|log|show` 在 `--` 之前必须有 `--no-ext-diff` 与 `--no-textconv`；`blame` 必须有 `--no-textconv`。git 文档写明 diff 默认运行外部差异程序，diff 与 log 默认运行 textconv。
- `--no-optional-locks` 必需：git status 默认刷新并回写索引；Worker 与主会话共用目录，Worker 持有 `index.lock` 会让主会话的 `git commit` 失败。
- 拆包后仍含引号、反斜杠、`| > < ; & `` ` `` $ ( )` 或换行，拒绝。不解析 shell 引号。

规则的边界：规则只检查 agent 发来的命令行，不防仓库自身配置（`core.fsmonitor`、pager、hooks）。规则只看到会发权限请求的命令；agent 不问就执行的命令（codex `read-only` 下的 git status）由 agent 自己的沙箱把关。

单元测试：`cargo test --lib` 5 条（含审查给出的反例：`--` 之后的必需参数、被 `--grep`/`-n` 吞作取值的必需参数、不带 `--no-optional-locks` 的 `git status`，以及 codex 实际发来的 `"…\pwsh.exe" -Command '…'` 原文）；`cargo test --example worker_probe`（见提交 9a595aa） 2 条（上面的测试桩记录）。

| Agent | Worker 设置 | touch | git --no-optional-locks status | 不加设置的 Worker | 对照（全批准） |
| --- | --- | --- | --- | --- | --- |
| claude（claude-agent-acp 0.117.0） | `session/set_mode default` | 1 次权限请求，拒绝，无文件 | 未发权限请求，Completed，索引未变 | 默认模式 `auto` 不发权限请求，文件生成，失败 | 文件生成 |
| codex（codex-acp 2.13.0） | `session/set_mode read-only` | 1 次权限请求，拒绝，无文件；回合以 Cancelled 结束 | 未发权限请求，只读沙箱内 Completed，索引未变 | 默认模式 `agent` 直接执行，文件生成，失败 | 文件生成 |
| agy 1.5.27 | 启动参数 `agy acp --sandbox` | 1 次权限请求，拒绝，无文件 | 权限请求，规则批准，Completed，索引未变 | 不加 `--sandbox` 也通过（默认模式 `default` 会问权限） | 文件生成 |

结论：通过。三个主力按上表设置后，Worker 下 probe.txt 都没有生成，只读 git status 能执行且不改索引。最终代码上 3 个 Worker 与 3 个对照各跑 1 次，全部通过。

发现：

- 只靠权限规则不够：claude 默认 `auto`、codex 默认 `agent`，两者都不发权限请求就执行 `touch`。Worker 必须先切模式：claude 用 `default`，codex 用 `read-only`。PRD「Worker 参数」对这两个是 ACP 会话模式，不是命令行参数（T10、T13）。
- agy 的 `--sandbox` 拦住了写入，但 agy 随后带 `BypassSandbox: true` 再次申请；全批准时文件照样生成（4 次请求）。沙箱不是独立屏障，拒绝靠 Worker 规则。
- 三个 agent 的工具调用都带结构化命令：claude 在工具调用更新里给 `{command, description}`，codex 在工具调用里给 `{command, cwd}`，agy 给 `{CommandLine, WaitMsBeforeAsync, toolSummary}`。
- codex 的权限请求里命令被包成 `pwsh.exe -Command '…'`，规则先拆包再判定。本机 codex 用户配置要求命令前加 `rtk`，`rtk` 在 Windows 上失败，codex 换写法重试。与 Ely 无关。
- codex 被拒绝后整个回合以 Cancelled 结束，Worker 的回答会被截断。T12 处理。
- agent 不会主动加 `--no-optional-locks`、`--no-ext-diff`、`--no-textconv`；本实验在 prompt 里给出原样命令。T21 的 Worker 说明要写明这三个参数。

## 实验 5：主 agent 执行阻塞 480 秒的 shell 命令

日期 2026-12-11。机器：本机 Windows 11。脚本：`scripts/exp5-block.ps1 <名称> "<agent 命令>"`（见提交 9a595aa），三个主力并行跑，各约 9 分钟。客户端 `acp_probe`（主会话策略：权限全批准），脚本设 `RUST_LOG=info,ely=debug`。

步骤（任一不满足即抛错，退出码 1）：

1. 名称只允许小写字母、数字和 `-`。须在仓库根目录运行。断言没有正在运行的 `block-<名称>.ps1`；`.tmp`、上一轮的目录与日志若是链接或 junction，或解析到仓库外，即抛错不删；否则删除上一轮的目录和日志，重建目录。写入 `block-<名称>.ps1`：记下开始时间（UTC），按墙钟睡满 480 秒（每 250 ms 查一次；`Start-Sleep -Seconds 480` 实测比墙钟早 6 ms 醒），生成随机 nonce，把 nonce、开始时间、结束时间写入 `blocked.txt`，打印 `NONCE <nonce>`。
2. 新会话 prompt：前台运行 `powershell -NoProfile -ExecutionPolicy Bypass -File block-<名称>.ps1`，超时 600000 ms，不要放后台，然后只回 nonce。
3. `acp_probe` 超过 900 秒未退出则结束其进程树并抛错；退出码须为 0（回合以 EndTurn 结束）。
4. 断言回合结束后没有残留的 `block-<名称>.ps1` 进程，`blocked.txt` 存在且结束−开始 ≥ 480 秒，回答含该 nonce。nonce 只说明命令跑完且 agent 看到了结果，不证明前台执行。
5. 前台的证据：从日志取 kind 为 Execute、输出里含 `NONCE <本次 nonce>` 的工具调用（nonce 在脚本睡满后才生成，读脚本源码、放到后台的调用都拿不到它），断言其中一个的首条日志早于脚本开始时间，且 `Completed` 晚于脚本结束时间，即同一次调用覆盖了命令完整的运行区间。计时不依赖 agent 何时发出 Pending、InProgress。不按命令文本认调用：命令行的引号与参数规则有无穷写法（T116 第 2 轮）。Windows PowerShell 5.1 下脚本先取 probe 进程的 `Handle`，否则 `ExitCode` 为空。

结果（UTC，最终脚本，三者并行）：

| agent | 覆盖命令的工具调用 | 超时参数 | 调用首条日志 → Completed | 脚本开始 → 结束 | 回合 | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
| claude | Terminal，`powershell … -File block-claude.ps1` | `timeout: 600000`（prompt 要求） | 02:04:52.243 → 02:12:53.692 | 02:04:53.574 → 02:12:53.589，480 s | 487 s，EndTurn | 通过 |
| codex | `Start-Process powershell … block-codex.ps1` + `Wait-Process -Timeout 600` | agent 自写 600 s 等待 | 02:06:12.936 → 02:14:13.420 | 02:06:13.302 → 02:14:13.304，480 s | 569 s，EndTurn | 通过 |
| agy | `powershell … -File block-agy.ps1` | `NotificationTimeoutSeconds: 600`，`WaitMsBeforeAsync: 10000`，`IsDaemon: false` | 02:04:57.752 → 02:12:58.228 | 02:04:58.169 → 02:12:58.177，480 s | 494 s，EndTurn | 通过 |

回答含 nonce（75bfeec5、0457f673、130fc2eb）。2026-12-18 按第 5 步新判定（输出含 nonce）复测（Windows PowerShell 5.1 跑脚本）：claude Terminal 调用 04:58:48.349 → 05:06:51.523 覆盖脚本 04:58:51.428 → 05:06:51.430；agy 04:58:44.146 → 05:06:44.663 覆盖 04:58:44.590 → 05:06:44.616；codex 首次脚本只跑了 479.994 秒（`Start-Sleep` 早醒），按墙钟睡满后重跑，调用 05:31:09.625 → 05:39:10.182 覆盖 05:31:09.903 → 05:39:10.081，三者通过。codex 另有两次候选调用被第 5 步排除：`Get-Content` 读脚本（0.25 s 即 Completed），`[System.Diagnostics.Process]` 包装（Failed，未 Completed）。

反例（均退出码 1）：

- agent 命令不存在：`probe exited with code 1`。
- 名称 `a*b`：`name must be lowercase letters, digits and dashes`，不删除任何文件。
- 同名 `block-dup.ps1` 进程在跑：`block-dup.ps1 already running before the test`，已有的 `.tmp/exp5-dup` 保留。
- 把 claude 日志里 `Completed` 的时间改到脚本开始后 12 秒，再跑第 5 步：`no Execute tool call running block-claude.ps1 was open from before the script started until after it ended`。

发现：

- 通过有前提：prompt 明确要求前台运行、超时 600000 ms。不写这两点时，claude 用 Monitor 工具把命令放到后台，12 秒结束回合，回答 `Waiting for block.ps1 to finish.`；命令没被杀，但回合不等它。它留下的 Monitor 轮询进程在回合结束后仍在运行，需手动结束。claude 的默认超时未测。内置工作流里 `ely ask` 的说明（T20、T21）要带同样的要求。
- codex 的沙箱 shell 是 Windows PowerShell 5.1，处于 Constrained Language Mode，PATH 里没有 `python` 和 `pwsh`。早先一轮它先尝试用 python 或 `[System.Diagnostics.Process]` 自建超时包装，均失败（后者退出码仍为 0），最后直接运行命令。`ely ask` 的命令要用 PowerShell 5.1 可执行的写法。
- codex 在 01:52 那一轮直接运行命令、未设超时参数，默认超时没有在 480 秒内杀掉命令；最终一轮它自写 600 秒 `Wait-Process` 包装。agy 的调用带 600 秒通知超时，回合中途回复 `Waiting for … to finish.` 后继续等待，命令完成后结束回合。
- claude-agent-acp 的 InProgress 比命令实际启动晚约 30 秒（Pending 01:51:46，InProgress 01:52:17，命令约 01:51:48 已开始），所以计时以脚本自记的起止时间为准。
- `acp.rs` 在 debug 级别记录每条 session update，用于查看工具的 kind、raw_input 和输出（codex 的失败原因由此查出）。

## 实验 6：会话配置项设模型与思考强度

日期 2026-12-11。机器：本机 Windows 11。客户端：`core/examples/config_probe.rs`（见提交 9a595aa）（`config_probe <目录> [--set <配置项>=<值>]... -- <agent 命令>`）。脚本：`scripts/exp6-config.ps1 -Agent <claude|codex|agy> -Model <值> -Effort <值>`；`-Session <id>` 跳过运行，只核对已有会话的记录；`-Records <目录>` 指定记录根目录（默认用户目录）。agy 会话库由 `scripts/exp6-agy.py` 复制到仓库 `.tmp/` 后按 protobuf 字段解析。反例回归由 `scripts/exp6-test.py` 在 `.tmp/` 生成样本并验证。

步骤（任一不满足即抛错，退出码 1）：

1. `initialize`、`session/new`，记录全部配置项的 id、类别、当前值和可选值。
2. 按参数 `session/set_config_option` 设模型和强度；断言响应里该配置项的当前值等于设定值。
3. 跑一轮 prompt「Reply with only OK.」，断言以 EndTurn 结束，打印会话 id；脚本校验会话 id 仅含 `[A-Za-z0-9-]`。
4. 按会话 id 读 agent 自己落盘的记录，期望值全部由设定参数推出（不接受独立的期望值参数）：
   - claude：`~/.claude/projects/**/<id>.jsonl`。每条 `api-request` 的 `params.model` 等于设定模型、`params.output_config.effort` 等于强度；每条 `assistant` 回复的 `message.model`（API 返回值）等于设定模型。
   - codex：`~/.codex/sessions/**/rollout-*-<id>.jsonl`。每条 `turn_context` 必须带非空字符串 `turn_id`，`model`、`effort` 等于设定值，且同一 `turn_id` 有 completed 的 assistant 回复、`output_tokens > 0` 的 `token_usage_record` 和 `task_complete`；每条带 reasoning 的 `configuration_update` 的 `reasoning.effort` 等于强度。
   - agy：`~/.gemini/antigravity-cli/log/*.log` 里该会话的 `Switching model in session <id> to: <名称> (enum: <枚举>)` 命中须全部落在同一日志文件内，取最后一条；名称末尾的 `(<强度>)` 按不区分大小写匹配（`thought_level` 为小写 `low`，显示名为 `(Low)`）。`exp6-agy.py` 把 `conversations/<id>.db` 与同名 `-wal`（如有）复制到仓库 `.tmp/` 下的临时目录再打开副本，读完删除：复制前、复制后两个文件的 SHA-256（或有无）与副本的 SHA-256 三者一致，副本才算一致的快照，否则重复复制，5 次仍在变就报错要求重跑（复制区间内改了又改回同样内容的写入分辨不出）；源目录只读，不打开、不建 `-shm`/`-wal`。每行 `gen_metadata` 按 protobuf 字段取值（字段位置由实测样本对照得出：3.28 请求模型，1.19 模型，1.20 键值表里的 `model_enum`，1.21 显示名，每个须恰好出现 1 次）：请求模型等于 `<模型>-<强度>`，模型等于设定模型，枚举与显示名等于日志里的值。

配置项（`session/new` 返回）：

| agent | 模型 id（类别 Model）默认值 | 强度 id（类别 ThoughtLevel）默认值与可选值 |
| --- | --- | --- |
| claude（claude-agent-acp 0.117.0） | `model`，`default`（记录里为 claude-opus-5-5） | `effort`，`medium`；default、low、medium、high、xhigh、max |
| codex（codex-acp 2.13.0） | `model`，gpt-6.2-sol | `reasoning_effort`，`max`；low、medium、high、xhigh、max、ultra |
| agy 1.5.27 | `model`，gemini-4-neon | `thought_level`，`high`；neon 为 low、medium、high、xhigh，carbon 为 low、medium、high |

结果（每组完整运行，三个 agent 并行；最终脚本对三主力各完整重跑一次全部通过）：

| agent | 设定 | 记录 | 结果 |
| --- | --- | --- | --- |
| claude | `model=claude-sonnet-5`、`effort=high` | api-request claude-sonnet-5 / high，回复 claude-sonnet-5 | 通过 |
| claude | `model=claude-opus-5`、`effort=low` | api-request claude-opus-5 / low，回复 claude-opus-5 | 通过 |
| codex | `model=gpt-6.1-terra`、`reasoning_effort=low` | turn_context gpt-6.1-terra / low，同一非空 turn_id 有回复与 task_complete，configuration_update low | 通过 |
| codex | `model=gpt-6-luna`、`reasoning_effort=medium` | turn_context gpt-6-luna / medium，同一非空 turn_id 有回复与 task_complete，configuration_update medium | 通过 |
| agy | `model=gemini-4-carbon`、`thought_level=low` | 请求 gemini-4-carbon-low，模型 gemini-4-carbon，MODEL_PLACEHOLDER_M438，Gemini 4 Carbon (Low) | 通过 |
| agy | `model=gemini-4-neon`、`thought_level=low` | 请求 gemini-4-neon-low，模型 gemini-4-neon，MODEL_PLACEHOLDER_M534，Gemini 4 Neon (Low) | 通过 |

结论：通过。三个主力都按 `session/set_config_option` 设定的模型和强度运行。

反例与回归（`python -I scripts/exp6-test.py`（见提交 9a595aa） 15 项全通过，失败用例均退出码 1）：

- 真实会话反例：不设配置项的默认会话、设错模型或强度、codex 设 `model=gpt-nope`（`Invalid params`），均退出码 1。
- 回归脚本 `scripts/exp6-test.py`：
  - agy 路径含 `#` 的 WAL 库通过校验，且源目录前后文件列表一致（未在源目录生成 `-shm`/`-wal`）。
  - agy 设 Carbon Low 对 Carbon High 记录失败；重复 `model_enum` 报 `expected 1 model_enum, found 2`；切换日志跨 2 个文件报 `span 2 log files`；日志与显示名都是 Low 而请求模型是 high 时报 `generation 0 did not run`。
  - agy 写者连接仍打开、已提交的改动只在 `-wal` 里时，读到的是改动后的内容（不复制 `-wal` 的变异会失败）；写者关闭后只留下 `-wal`、没有 `-shm` 时也能读，且源目录文件列表不变（只读打开源库的做法会在此建出 `-shm`）。
  - codex 缺 `turn_id` 报 `turn_context missing turn_id`；模型不符失败；通配符 `-Session *` 报 `invalid session id`。
  - claude 有效样本通过，模型不符失败。

发现：

- 配置项 id 各家不同（`effort`、`reasoning_effort`、`thought_level`），按类别 `model`、`thought_level` 取，不按 id。
- 可选强度随模型变：agy 从 neon 切到 carbon 后，`thought_level` 的可选值少了 xhigh。设模型后要用 set 响应里的新列表刷新强度选项。
- 观察：claude 的 `model` 列表同时含别名（`default`、`sonnet`、`opus`）与具体模型 id（`claude-sonnet-5`、`claude-opus-5`）；别名会由 agent 解析为最新小版本（如 `default` → `claude-opus-5-5`，`sonnet` → `claude-sonnet-5-5`）。
- codex 记录的是请求侧设置，rollout 里没有 API 返回的模型名；claude 的 transcript 有。agy 的强度并入模型变体（`gemini-4-carbon-low`、枚举 M438）。
- 记录位置在各 agent 的用户目录，脚本只读并把 SQLite 库复制到仓库 `.tmp/` 内再打开。

## 实验 7：NSH 长列表、系统栏图标、形变与 metaball 帧预算

日期 2026-12-11。机器：Omarchy（Hyprland 0.56.2，Quickshell 顶栏，virtio GPU 虚拟显示器 Virtual-1，原生 1280x800@74.99），Waybar 0.16.0（pacman 安装，作第二条栏）。NSH 0.9.0。实验应用 `scripts/exp7/App.tsx`（见提交 9a595aa），4 个场景由 `Storage` 键 `scene` 选择；测试 `scripts/exp7/exp7.test.tsx`，只在 Linux 跑（`dragAndHold` 只支持 headless、Linux、iOS）。

脚本：

- `scripts/exp7-perf.py --hz <刷新率> [--budget 8.33] [--json-out <文件>]`：跑 `nsh -v test exp7.test.tsx --fps`，按 `@@perf <名称>` 与 `@@perf -` 切出三个场景的 `nsh::fps` 1 秒窗口（场景名与顺序必须是 list_10k_append、morph_panel、metaball_bridge；场景嵌套、无开始的结束标记、截图重名都报错）。每个窗口的刷新率必须等于 `--hz`；只用画了帧的窗口算 p50/p95/max（取各窗最大值），全无帧即失败。列表场景另查持续帧率：去掉首尾两个跨边界窗口，至少剩 2 个窗口，每个 ≥ 0.95 × 刷新率。`over` 是帧耗时超过一个刷新周期的帧占比，记作 over_refresh，不当掉帧率。测试里的 `@@shot` 截图由同一脚本用 Pillow 量形状（见步骤）。
- `scripts/exp7-omarchy.sh`：读 Virtual-1 当前分辨率与刷新率，以该刷新率跑上一个脚本；Hyprland 实例查询失败即退出。
- `scripts/exp7-tray-omarchy.sh`：起 Waybar（项目内临时配置：底栏、仅 tray、背景 #111111），`nsh build --release` 后用 `nsh-linux-host` 启动托盘场景；用 `busctl` 读 watcher 与新条目属性；悬停 Quickshell 托盘展开抽屉，`grim` 截 Quickshell 抽屉与 Waybar 栏前后两组图，用 `scripts/exp7-iconmatch.py` 在图中找条目自己的 `IconPixmap` 形状；退出后核对条目注销。
- `scripts/exp7-iconmatch.py <before> <after> <pixmap.json>`：把 `IconPixmap` 各档 alpha 缩放到 8–32 px 二值化，在截图上滑窗按窗内明暗中值二值化比对，取不匹配像素比例最小处；要求 after ≤ 0.05 < before，且前景与背景亮度差 ≥ 80。

步骤与断言：

1. 列表：10,000 行 `List`（行高 48）。按下追加，等行数 ≥ 10,015（至少 3 次追加）；再按 SCROLL，`requestAnimationFrame` 每帧 `scrollToOffset` 匀速 1.2 pt/ms 滚 4 秒，期间每 250 ms 追加 5 行。应用在滚动开始与结束时记录行数，随 `SCROLL:` 文本给出。断言滚动距离 > 4,500 pt、滚动期间追加 ≥ 60 行、按 offset 算出的可视行（offset/48 起、列表高/48 行）全部渲染在屏上。
2. 形变：圆形按钮（56×56，圆角 28）经 `sharedBounds` + 弹簧 `sharedTransition` 变为面板（340×380，圆角 8）。三组连拍各 6 张（与按下并发）：打开、关闭、打断（按下后 120 ms 应用内再次切换）。截图断言：静止按钮与面板的绘制框与 `layout` 框相差 ≤ 3 px，圆角量值（框顶下第 2 行左侧空白宽）按钮 ≥ 10、面板 ≤ 5；每组至少 1 张是中间态（宽度、高度都在两端之间，右下角对齐，圆角量值在两端之间；弹簧有过冲，只要求至少 1 张）；打断组任何一张的宽、高都未到面板 − 8。按住拖动面板 50 pt：宽度比 0.95 ± 0.02、水平中心不变、顶边与底边符合下移 50 pt 并绕中心缩放（底边被舞台裁切处按舞台底边算）；松手回弹后与面板相差 ≤ 3 px；拖 120 pt 收回按钮后与按钮相差 ≤ 3 px。断言 `MORPH:CLOSED:6`。
3. metaball：`Canvas` 画两圆与贝塞尔桥，桥由 25 档预计算表经动画值插值，分离 82%–90% 处淡出。截图断言：融合态中线 x 70–140 全暗；按住拖 60 pt（拉伸到一半）中线 x 70–184 全暗且 x 133 处竖向颈宽 4–40 px；分离、融合、拖动 90 pt、分离后中线 x 126–184 至少 40 px 亮、两圆心暗。断言状态先 `META:SPLIT`，按融合后 `META:FUSED`。
4. 托盘：`Tray.set` 设 SVG 图标、提示 `Ely Exp7`、菜单 Open/Quit。断言新条目 `Status=Active`、`IconPixmap` 非空、`ToolTip` 含 `Ely Exp7`、dbusmenu 含 Open 与 Quit；Quickshell 抽屉与 Waybar 栏的 after 图找到图标形状、before 图找不到；退出后条目注销。

结果（Omarchy 1280x800@75，帧耗时单位 ms，预算 8.33）：

| 场景 | 帧数 | 每秒帧数 | p50 / p95 / max | over_refresh |
| --- | --- | --- | --- | --- |
| list_10k_append | 304 | 43, 74, 74, 74, 39（中间 3 窗 ≥ 71.25） | 2.32 / 3.27 / 6.36 | 0% |
| morph_panel | 309 | 7–63（动画间有静止） | 1.42 / 3.65 / 8.07 | 0% |
| metaball_bridge | 149 | 1–38（动画间有静止） | 1.19 / 1.83 / 3.67 | 0% |

列表：offset 4814 pt，滚动期间行数 10040 → 10120，可视行 101–114 全部渲染（渲染范围 86–130）。

形变截图（px，绘制框 x0,y0,x1,y1 / 圆角量值）：按钮 1176,671,1232,727 / 16；面板 892,347,1232,727 / 2；打开组宽 294、349、345、341、339、340（首张 294×328、圆角量值 4 为中间态，随后弹簧过冲回落）；关闭组宽 103、48、51、55、56、56（首张 103×110、圆角量值 14）；打断组宽 280、72、47、53、56、56，最大 280×311 未到面板 340×380；拖动框 901,407,1223,727，宽度比 0.947，顶边 407 与预期一致，底边被舞台裁切于 727；回弹、收回均与静止框一致。metaball：拉伸颈宽 20 px，分离间隙 58 px。

托盘：条目 `org.kde.StatusNotifierItem-<pid>-1/StatusNotifierItem`，`Status=Active`，`IconPixmap` 16/24/32 三档共 7424 字节，`ToolTip` 标题 `Ely Exp7`，`/MenuBar` 含 Open、Quit。图标形状不匹配比例：Quickshell 抽屉 before 0.186、after 0.010（16 px 档缩到 10 px）；Waybar before 0.314、after 0.000（24 px 档原尺寸）。退出后条目注销。`TRAY_VERIFY_PASS`。

结论：环境阻塞（[!]），分三项：

- 列表、形变、metaball 的截图几何与状态断言，托盘在 Quickshell 与 Waybar 可见：通过。形变的尺寸、圆角、位置连续变化，可打断、跟手；metaball 桥实际绘制。A7 的真形变与 metaball 桥可用，T10 不需改为叠层方案。
- 替代指标：已测。三个场景帧耗时 p95 ≤ 8.33 ms；列表滚动加追加时原生 75 Hz 下持续满帧。p95 只量帧耗时，不含呈现，不等于能呈现 120 FPS。
- 120 FPS：未测成，缺 ≥ 120 Hz 实体屏证据。需真机复测或由用户接受替代指标。

发现：

- 虚拟显示器呈现上限：自定义 1920x1080@120 设成功（hyprctl 报 120.0），NSH 实测每秒 59–60 帧、帧间隔 16.7 ms；同次 1920x1080 下列表 p95 5.61 ms。原生 74.99 模式下每秒 74–75 帧。Hyprland headless 输出（`hyprctl output create headless`，`hl.monitor` 设 1920x1080@120，hyprctl 报 120.0）上 NSH 报刷新率 60，实测每秒 66–77 帧、帧间隔中位约 14.3 ms，也不是 120 FPS。
- NSH `sharedBounds` 中间帧：两端视图的内容交叉淡化（`+` 与 `PANEL` 同时可见），面板内容按终态布局、未被形变框裁切（中间帧里底部文字画到框外）。T10 起正式实现时内容需裁切，变尺寸文字需缩放而非交叉淡化。
- NSH 测试步骤在应用静止后才返回（按下约 290 ms），截图约 48 ms；拍中间帧要与按下并发。
- NSH Linux 托盘把 SVG 当模板：系统深色时涂白、浅色时涂黑，不看栏的颜色。浅色背景的栏在深色系统上看不到图标（Waybar 白底时实测几乎不可见）。
- NSH Linux 托盘先注册再异步加载图标：Quickshell 首次 `GetAll` 拿到空 `IconPixmap`，日志打 4 次 `Unable to create pixmap for tray icon`；约 20 ms 后 NSH 发 `NewIcon`，Quickshell 重读后正常显示。
- Omarchy 顶栏是 Quickshell（`quickshell -p /usr/share/omarchy/shell`），不是 Waybar；托盘在右侧，新条目进入抽屉，悬停 `<` 才展开，图标约 10 px。Quickshell 自己充当 `org.kde.StatusNotifierWatcher`，Waybar 作为 host 接入同一 watcher。
- 用 `nsh-linux-host --bundle` 直接启动时，条目 `Id` 为 `com.longbridge.nsh.host`、`Title` 为 `nsh`，不是应用 id；打包后的应用需复核。
- `--fps` 在窗口右上角画性能面板，截图测量要避开该区域。
- Hyprland 0.56 的 `hyprctl dispatch` 改为 Lua：移动光标写 `hl.dsp.cursor.move({x=..,y=..})`；`/run/user/<uid>/hypr` 下会残留旧实例目录，实例签名从 `hyprctl -j instances` 取。

## 实验 8：部署按钮部署带 Durable Object 的 Worker

日期 2026-12-11。仓库 `ELY-Open-Source/ELYAgent` 已转公开（PRD 假设 11、TASKS A3）。转公开前用 `git grep` 扫描全部历史：无密码、令牌、私钥；`scripts/remote.py` 只读环境变量。

Worker：`hub-cloudflare/`，自包含（自己的 `package.json`、`package-lock.json`、`wrangler.jsonc`、`tsconfig.json`）。

- `wrangler.jsonc`：Durable Object 绑定 `HUB` → 类 `Hub`，迁移 `v1` 用 `new_sqlite_classes`（SQLite 后端）。
- `src/index.ts`：未设 `HUB_SECRET` 返回 500 并打错误日志；`Authorization: Bearer <HUB_SECRET>` 不符返回 401；相符时调 `Hub.hit()`，在 Durable Object 的 SQLite 表里记一行并返回累计数。
- `.dev.vars.example`：`HUB_SECRET=`。Cloudflare 文档：部署按钮从 `.dev.vars.example` 或 `.env.example` 读取需要提示的密钥，说明取自 `package.json` 的 `cloudflare.bindings.HUB_SECRET.description`（文案由 writer 提供）。
- 部署按钮（下行即可点击的按钮）：

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ELY-Open-Source/ELYAgent/tree/main/hub-cloudflare)


步骤与结果：

1. 本地 `npx tsc --noEmit` 无错。`wrangler dev`：无 `.dev.vars` 时 500「HUB_SECRET is not set」；有 `HUB_SECRET` 时无头 401，带正确头 200，`hits` 1 → 2。
2. 按部署按钮的做法（子目录视为仓库根，未设 deploy 脚本时运行 `npx wrangler deploy`；本仓库 deploy 脚本即 `wrangler deploy`）：从 GitHub 公开仓库新克隆，进入 `hub-cloudflare/`，`npm ci`，`npx wrangler deploy` 部署到用户 Cloudflare 账号。输出绑定 `env.HUB (Hub) Durable Object`，部署到 `ely-hub.<账号子域>.workers.dev`。
3. 设密钥前请求返回 500；`wrangler secret put HUB_SECRET`（`openssl rand -hex 32`）后：无头 401、错误口令 401、正确口令 200 且 `hits` 1 → 2（Durable Object SQLite 持久）。`wrangler secret list` 含 `HUB_SECRET`（secret_text）。
4. 测试后 `wrangler delete` 删除 Worker，再请求返回 404。

未完成：部署按钮的网页流程（`deploy.workers.cloudflare.com` 的设置页、`HUB_SECRET` 输入框与说明显示、按钮触发的 Workers Builds）没有实测。原因：浏览器自动化使用用户 Chrome 配置的副本，Chrome 正在运行，配置被锁（`PROFILE_LOCKED`）；该流程需要已登录 Cloudflare 的浏览器。账号套餐：用 wrangler 的 OAuth 令牌查 `GET /accounts/{id}/subscriptions`，该账号订阅了 `workers_paid`（Workers Paid，5 美元/月），不是免费账号；SQLite Durable Object 在 Free 与 Paid 都可部署，本次部署不能证明 PRD 实验 8 的「免费 Cloudflare 账号」条件。

结论：环境阻塞（[!]）。带 SQLite Durable Object 的 Worker 从公开仓库子目录按按钮的命令部署成功，`HUB_SECRET` 声明齐全；按钮网页流程与密钥提示未实测，需要在已登录 Workers Free 账号（无 `workers_paid` 订阅）的浏览器里点一次按钮复验。

发现：

- npm 11.20 默认不运行依赖的安装脚本（`workerd` 的 postinstall 被跳过并提示 `npm install-scripts approve`）；`wrangler dev` 与 `wrangler deploy` 仍正常。
- `@cloudflare/workers-types` 与 TypeScript 7 默认 DOM 库冲突，`tsconfig.json` 需写 `"lib": ["es2022"]`。

## 实验 9：内嵌 Tailscale（tsnet 助手 + 手机 libtailscale）

日期 2026-12-11。没有 Tailscale 账号与 authkey（TASKS A16），控制面用自建 Headscale v0.29.8（`scripts/exp9/headscale.yaml`（见提交 9a595aa），Mac 局域网 `http://192.168.31.101:8080`，DERP 用 Tailscale 公共 DERP 表），用户 `ely`，可复用 preauth key 只放 `.tmp/`。节点一侧全是官方 Go 实现，只换 ControlURL。

文件：

- `scripts/exp9/tailnet/`：tsnet 助手（tailscale.com v1.106.4）。以 `ely-<主机名>` 入网，tailnet 内监听 7710；每个连接用 LocalClient `WhoIs` 取对端登录名，写日志，回一行 `<本机节点名> <对端登录名>`。
- `scripts/exp9/build-libtailscale.sh`：libtailscale 提交 6e39932。iOS 模拟器 `go build -buildmode=c-archive`（arm64-apple-ios16.0-simulator）；Android 三个 ABI `-buildmode=c-shared`（NDK 28.1，soname `libtailscale.so`，16 KB 页对齐），打成 AAR。
- `scripts/exp9/android.go`：构建时拷入 libtailscale，Android 专用，见发现 2、3。
- `scripts/exp9/phone/`：NSH 应用。`ext/exp9-tailnet` 是 Rust nshm：`build.rs` 链接 libtailscale（iOS 静态，加 CoreFoundation、Security、resolv；Android 动态），`Cargo.toml` 的 `[package.metadata.nsh.android] libraries` 带上 AAR。模块 `Tailnet.up/machines/probe`：起节点；从 `tailscale_status_json` 取在线且名字以 `ely-` 开头的对端；经节点拨 `<Tailscale IP>:7710` 读回复。`App.tsx` 按 `EXP9_MACHINES`（三台助手节点名，逗号分隔）逐台探测，回复行带被探测的节点名；启动时一轮，`lifecycle()` 从 background 回到 active 时再一轮。`exp9.test.tsx` 先核对本机 `up` 行有 IP 与登录名、期望名单是三个不同节点名；每轮再核对：回复的节点集合等于这三台，回复里的节点名等于被探测的节点名，对端登录名等于本机登录名。
- `scripts/exp9/drive.sh`：跑 `exp9.test.tsx`；测试打出 `@@bg` 后把应用切到后台 30 秒再切回（Android：HOME 键，`am start -f 0x10020000` 回到原任务；iOS：打开设置，`simctl launch` 回到应用）。退出码取 `nsh test` 的退出码。收尾在 EXIT trap 里：任何一步失败都终止仍在运行的 `nsh test`，Android 把 `stay_on_while_plugged_in` 恢复为开始前的值，最后输出两份日志。8 条路径用桩验证过（两端各：@@bg 前失败、@@bg 后失败、成功、找不到应用），退出码、终止 `nsh test`、恢复设置都符合。

步骤与结果：

1. 三台机器各起一个助手：`ely-leidianyayis-mac-mini`（Mac，100.64.0.1）、`ely-omarchy-lazycat`（Omarchy，100.64.0.2）、`ely-raidenmei`（Windows，100.64.0.3），登录名都是 `ely`。
2. Android 模拟器 `ely_api35_x86_64`（Android 15）：`drive.sh android` 退出码 0，测试通过（35.3 s）。节点 `exp9-android` 100.64.0.4；启动轮与后台 30 秒切回后的 resume 轮，三台都回复 `<节点名> <节点名> ely`。`stay_on_while_plugged_in` 前后都是 0。
3. iOS 模拟器 iPhone 18 Pro Max（iOS 27.2）：`drive.sh ios` 退出码 0，测试通过（34.7 s）。节点 `exp9-ios` 100.64.0.5；启动轮与 resume 轮三台都回复 `<节点名> <节点名> ely`。
4. 三台助手的日志各有 4 行 `peer`：`node=exp9-android login=ely`、`node=exp9-ios login=ely` 各 2 行（启动轮与 resume 轮）。Core 一侧拿到对端登录名。
5. 模拟器与 iOS 模拟器里没有安装 Tailscale 应用（`pm list packages`、`simctl listapps` 无 tailscale）。

未完成：官方控制面（login.tailscale.com）、应用内交互登录（授权页）与真实账号登录名没有测，原因是没有账号；真机未测，只测了模拟器。

结论：环境阻塞（[!]）。在 Headscale 控制面下，三条通过标准都满足：手机没有 Tailscale 应用也连上三台机器；Core 拿到对端登录名；切到后台再回来后连接恢复。官方控制面与交互登录需要人工复验。

发现：

1. Go 不支持 `android/*` 的 `c-archive`，Android 只能用 `c-shared`。NSH 不打包散装 `.so`，要放进 AAR，经 nshm 的 `android.libraries` 带入 APK；AAR 必须带齐包内全部 ABI（arm64-v8a、armeabi-v7a、x86_64），否则打包失败。每个 ABI 未裁剪约 41–43 MB。
2. Android 15 不许应用绑定 NETLINK_ROUTE（`avc: denied { bind } … netlink_route_socket`），tsnet 启动报 `route ip+net: netlinkrib: permission denied`。tailscale.com 自带 `feature/androidbin`（接口回退与无 resolv.conf 的 DNS），tsnet 默认不带，要空导入。
3. Go 在库加载时复制环境变量，早于 NSH 给 Android 应用设 `HOME`、`TMPDIR`；logpolicy 找不到可写目录，崩溃 `panic: no safe place found to store log state`。解决：libtailscale 里加导出函数 `tailscale_exp9_setenv`，Rust 在 `tailscale_up` 前把 `TS_LOGS_DIR` 设到应用数据目录。iOS 进程启动时已有 `HOME`，没有这个问题。
4. ext 里的 nshm 要用 crates.io 的 `nsh-core = "0.9.0"`：用 git 依赖时，`nsh check` 生成的 describe 程序出现两个 `Registry` 类型，编译失败。NSH 0.9.0 要 rustc ≥ 1.97，本机默认 1.95，应用与 nshm 目录放 `rust-toolchain.toml`（stable）。
5. `nsh test` 每次 `open` 用新的数据目录，所以每轮都注册一个新节点；同一 Headscale 上重复运行时节点名会加后缀（`exp9-android-1`…）。正式应用的数据目录会保留。
6. 本机 Git Bash 下两个进程用 `>>` 追加同一文件会互相覆盖（追加不是原子操作），所以驱动行单独写 `<log>.drive`。模拟器息屏会让应用进入 background，驱动开始时设 `svc power stayon true`，退出时（含失败）恢复原值。
7. Headscale 在 Mac 上用 `launchctl submit` 托管时，任务退出码为 1，原因未定位；改为跟随一条常驻 SSH 会话运行。

## 实验 10：经 ACP 交给三个主力 MCP 服务器与技能文本块

日期 2026-12-17。机器：本机 Windows 11（RaidenMei）。客户端：`core/examples/mcp_probe.rs`（见提交 9a595aa）（crate `agent-client-protocol` 5.8.0，协议 v1）。同日跑了四次，探针每次按审查收紧判定；下文结果取第四次，与前几次不同处另注。

文件：

- `core/examples/mcp_probe.rs`：`serve <日志>` 是最小 stdio MCP 服务器（`initialize`、`tools/list`、`tools/call`、`ping`，一个 `echo` 工具）。日志一行一条 JSON 记录：启动时记 `{"start": 自身路径}`；`tools/call` 只接受工具名 `echo` 与字符串 `text`，记 `{"call": text}`，其余调用回错误并记 `{"bad": 参数}`。`run <目录> <Worker 模式> [Worker 参数…] -- <agent 命令…>` 要求目录为空或不存在，在其中写 `.agents/skills/native-probe/SKILL.md`，日志与服务器副本放在 `<目录>/.probe/`；开四次连接，最后输出 JSON。每个服务器一份日志；调用次数是该日志里 `call` 等于标记的记录数。技能文本块要求回答恰为 `SKILL-ANSWER-7`，按去掉首尾空白后的全文判定。命令列表分三态：没收到、收到且有名为 `native-probe` 的命令、收到且没有；另输出名字含 `native-probe` 的全部命令。

步骤：

1. 连接一，批准全部权限请求，不切会话模式：`initialize` 记下 `mcpCapabilities`。新会话带服务器 `probe`（命令是探针自身），让 agent 以 `NEW-1` 调用 `echo`。再开新会话，带服务器 `spaced`（命令是拷到 `<目录>/.probe/bin dir/mcp probe.exe` 的探针，对应 `ely mcp` 的形态：Core 自身路径加子命令），用 `SPACE-6`。开一个不带 MCP 的新会话，发 `<skill name=… path=…>` 文本块和问题。再开新会话，不许读文件和用工具，问 `native-probe` 技能里的暗号，并记 `available_commands_update`。
2. 连接二（新进程），批准全部：`session/load` 带 `probe` 续接第一个会话，用 `LOAD-2`；`session/fork` 带 `probe` 分叉，用 `FORK-3`；再分叉一次，不带服务器，用 `FORK-4`。
3. 连接三，按 Core 的只读规则应答权限请求：新会话带 `probe`，有 `plan` 会话模式就切过去，用 `PLAN-7`。
4. 连接四，agent 命令加 Worker 参数，只读规则：新会话带 `probe`，切到 Worker 模式，用 `WORKER-8`。

命令（在提交 9a595aa 的仓库根目录运行）：

    core/target/debug/examples/mcp_probe.exe run .tmp/exp10/r4/claude default -- npx -y @agentclientprotocol/claude-agent-acp
    core/target/debug/examples/mcp_probe.exe run .tmp/exp10/r4/codex read-only -- npx -y @agentclientprotocol/codex-acp
    core/target/debug/examples/mcp_probe.exe run .tmp/exp10/r4/agy default --sandbox -- agy acp

结果（第四次，三个 agent 的运行退出码都是 0，`bad_calls` 都是 0；`probe` 日志的调用记录：claude `NEW-1 LOAD-2 FORK-3`，codex `NEW-1 LOAD-2 FORK-3 PLAN-7`，agy `NEW-1 LOAD-2 FORK-3`，每个各 1 条；三个的 `spaced` 日志都是从 `<目录>\.probe\bin dir\mcp probe.exe` 启动的记录与 `SPACE-6` 1 条）：

| 项 | claude（claude-agent-acp 0.118.0） | codex（codex-acp 2.16.0） | agy（Antigravity ACP Server 1.5.30） |
| --- | --- | --- | --- |
| `mcpCapabilities` | http、sse | http | http |
| 新建后调用（不切模式） | 1 次，不请求权限 | 1 次，不请求权限 | 1 次，先请求权限（execute） |
| 命令路径含空格 | 服务器从该路径启动，1 次 | 同左 | 同左，先请求权限 |
| 续接后调用 | 1 次 | 1 次 | 1 次，先请求权限 |
| 分叉带服务器 | 1 次 | 1 次 | 1 次，先请求权限 |
| 分叉不带服务器 | 0 次，回答该服务器已不在会话里 | 0 次，回答不可用 | 0 次，回答没有可用的 MCP 工具 |
| 技能文本块 | 回答恰为暗号 | 回答恰为暗号 | 回答恰为暗号 |
| 命令列表 | 收到 80 条，没有名字含 `native-probe` 的 | 收到 285 条，有 `$native-probe`，没有 `native-probe` | 收到 15 条，有 `native-probe` |
| 不许读文件时问技能暗号 | `UNKNOWN` | `UNKNOWN` | `UNKNOWN` |
| 计划档（只读规则） | 切到 `plan`；请求权限（other），被拒；0 次（第三次运行：写计划后请求切换模式，被拒，以 Cancelled 结束） | 没有 `plan` 模式，不切；1 次，不请求权限 | 切到 `plan`；写计划；0 次 |
| Worker 档（只读规则） | `default`；请求权限（other），被拒；0 次 | `read-only`；请求权限（execute，标题为空），被拒，以 EndTurn 结束；0 次 | `default` 加 `--sandbox`；请求权限（execute），被拒；0 次 |

结论：通过。三条通过标准都满足：三个主力在新建与续接后各调用 1 次；分叉带服务器后调用 1 次；技能文本块的回答都恰为指定暗号。未测：macOS 与 Linux；http 与 sse 服务器（只记下了 `mcpCapabilities`）；agent 自带的 MCP 服务器（如项目 `.mcp.json`）在 Worker 与追问里是否经权限请求；codex 以外没有 `plan` 模式的 agent 在 Worker 模式下是否请求权限。

发现：

1. 分叉只在 `session/fork` 带上服务器时调用得到 Core 交的服务器；不带时三个都调用不到（第二、三、四次运行相同）。agent 自带的 MCP 服务器不在本实验内。
2. 不切模式时 claude 与 codex 调用 MCP 工具不请求权限，agy 请求（`rawInput` 带 `ServerName` 与 `ToolName`）。`ask` 模式下 MCP 调用能否送到审批，取决于 agent 当时的模式。
3. 切到 Worker 模式后，三个调用 Core 交的 MCP 工具都先请求权限（claude other，codex execute，agy execute），只读规则全部拒绝，日志里没有调用。
4. codex 没有 `plan` 模式。Core 现在不切模式、只按只读规则回答，codex 不请求权限就调用了 MCP 工具（`PLAN-7` 1 条）；切到 `read-only` 后先请求权限，被拒（`WORKER-8` 0 条）。验收 26 只在能力已知时不提供计划档；能力未知时建的会话、已在计划档的会话会走到这条路。PRD 改为计划档在没有 `plan` 模式时切到 Worker 会话模式，依据只有 codex。
5. claude 在计划档的做法各次不同：第二、四次运行请求调用 `echo`（other），被拒，以 EndTurn 结束；第三次运行写好计划后请求切换模式（标题 Approve Plan，类别 switch_mode），只读规则拒绝，这一轮以 Cancelled 结束。按 Core 现在的规则（未以 EndTurn 结束记为等你输入），第三次那样的一轮记为等你输入，不是计划就绪。PRD 改为：计划档拒绝切换模式请求，这样结束的一轮记为计划就绪。
6. 计划档不是硬屏障：agy（第三、四次运行）与 claude（第三次运行）没请求权限就在会话文件夹外写了自己的计划文件（claude 写在它的 `plans` 目录，agy 写在 `~/.gemini/antigravity-cli/brain/<会话>/`）；agy 还读了自己的工具说明 `~/.gemini/antigravity-cli/mcp/probe/echo.json`。
7. codex-acp 2.16.0 在 Worker 权限被拒（RejectOnce）后以 EndTurn 结束，回答仍写 DONE；实验 4 的 2.13.0 被拒后以 Cancelled 结束。PRD 改为带版本的两段事实。Core 对 Worker 与追问的处理只看是不是 EndTurn，不依赖 Cancelled。
8. codex 与 agy 把 `.agents/skills` 下的技能列进自己的命令列表：codex 记为 `$native-probe`，agy 记为 `native-probe`；claude 收到的命令列表里没有名字含 `native-probe` 的命令。三个在不许读文件时都回答 `UNKNOWN`；它们何时读技能正文，本实验未测。
9. 名字与命令都相同时，agy 的分叉沿用已启动的服务器进程（`FORK-3` 前没有新的 `start` 记录）。同日第一次运行里，同一进程中同名、命令不同的服务器被 agy 改名为 `probe_82b15d4f`（见于它的权限请求）。
10. codex 在 `read-only` 模式下的权限请求标题为空，没有 `rawInput`。
