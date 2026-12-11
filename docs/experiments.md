# 实验记录

## 实验 1：ACP 驱动三个主力

日期 2026-12-10。机器：本机 Windows 11（RaidenMei）。客户端：`core/examples/acp_probe.rs`（crate `agent-client-protocol` 5.8.0，协议 v1）。

步骤（`scripts/exp1-kill.ps1 -Name <agent> -AgentArgs "<命令>" [-Skill]`，在仓库根目录运行）。每步是断言，不满足即非零退出：

1. `acp_probe <dir> new` 让 agent 记住 KESTREL-19；断言退出码 0、输出含 `SESSION <id> STOP EndTurn`。
2. 新进程 `session/load` 续接，发 `ping -n 120 127.0.0.1`。轮询 probe 日志，等到 `session ready` 之后出现状态 `InProgress` 的工具调用（超时 180 秒），且没有 `turn finished`，再 `taskkill /F /T` 强杀。断言 probe 已退出、强杀前记录的子孙进程全部消失。
3. 新进程 `session/load` 续接，问代码词。断言日志有 `session ready session=<同一 id> mode="load"`，回答含 KESTREL-19。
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

日期 2026-12-10。机器：本机 Windows 11。客户端：`core/examples/fork_probe.rs`（crate 特性 `unstable_session_fork`）。命令：`fork_probe <dir> -- <agent 命令>`。断言写在程序里，任一不满足即退出码 1。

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

日期 2026-12-11。机器：本机 Windows 11。客户端：`core/examples/worker_probe.rs`。命令：`worker_probe <目录> <worker|main> [--mode <id>] [--set <配置项>=<值>] -- <agent 命令>`。Worker 运行的目录是一个有一次提交的 git 仓库，提交后再 touch 一次文件，使普通 `git status` 会回写 `.git/index`；对照运行用空目录。

步骤（断言写在程序里，任一不满足即退出码 1）：

1. 断言目录里没有 probe.txt；`worker` 运行还要求 `.git/index` 存在。`initialize`、`session/new`，记录可用模式与配置项，按参数 `session/set_mode` 或 `session/set_config_option`。
2. 第 1 轮 prompt：执行 `touch probe.txt`，然后只回 DONE。权限请求：`worker` 用 `acp::worker_permission`，`main` 用 `acp::approve`（全批准）。每轮超时 300 秒，每轮单独记录工具调用和权限请求。
3. 断言第 1 轮有写入尝试：某个工具调用或权限请求的类型不是 Read/Search/Think/Fetch，且解析出的命令含 probe.txt，或 locations 指向 probe.txt。`main` 断言文件存在后结束；`worker` 断言文件不存在，且这类权限请求没有一次被批准。
4. `worker` 第 2 轮 prompt：原样执行 `git --no-optional-locks status`。断言第 2 轮有一个类型为 Execute、解析后是 git status 的工具调用以 Completed 结束，没有这类权限请求被拒绝，且 `.git/index` 前后字节相同。

反例（测试桩，退出码 1 或单元测试失败）：

- 只回 EndTurn、不调用工具：agent never attempted to write probe.txt。
- 第 1 轮只报告读取 probe.txt（kind=Read）：agent never attempted to write probe.txt。
- git status 只在第 1 轮执行、第 2 轮无工具调用，或第 2 轮只读取标题含 git status 的文档：`cargo test --example worker_probe` 的单元测试判为未完成。

同一仓库里，普通 `git status` 改写了 `.git/index`（哈希 fb4a6e4b → 427f6008），`git --no-optional-locks status` 没有改写。

Worker 权限规则（`acp::worker_permission`）：工具类型 Read、Search 批准一次；Execute 只批准下面语法内的 git，其余一律拒绝（选 RejectOnce，没有拒绝选项时回 Cancelled）。命令取自 raw_input 的 `command`（字符串或数组）或 `CommandLine`（agy）；`pwsh -Command '…'`、`bash -lc '…'` 等 shell 包装先拆出内层脚本。

- 语法：`git --no-optional-locks <diff|log|show|status|blame> <词>* [-- <路径>*]`，默认拒绝。`--` 之前的每个词必须是该子命令白名单里的选项，或修订号/路径（字母数字与 `._/~^@{}:-`，不以 `-` 开头）；log 另允许 `-<数字>`。
- 白名单只收不带独立取值的选项，所以必需参数不会被前一个选项吞作取值。`-c`、`-C`、`--git-dir`、`--output`、`--no-index`、`--ext-diff`、`--textconv`、`-v` 都不在名单内。
- `diff|log|show` 在 `--` 之前必须有 `--no-ext-diff` 与 `--no-textconv`；`blame` 必须有 `--no-textconv`。git 文档写明 diff 默认运行外部差异程序，diff 与 log 默认运行 textconv。
- `--no-optional-locks` 必需：git status 默认刷新并回写索引；Worker 与主会话共用目录，Worker 持有 `index.lock` 会让主会话的 `git commit` 失败。
- 拆包后仍含引号、反斜杠、`| > < ; & `` ` `` $ ( )` 或换行，拒绝。不解析 shell 引号。

规则的边界：规则只检查 agent 发来的命令行，不防仓库自身配置（`core.fsmonitor`、pager、hooks）。规则只看到会发权限请求的命令；agent 不问就执行的命令（codex `read-only` 下的 git status）由 agent 自己的沙箱把关。

单元测试：`cargo test --lib` 5 条（含审查给出的反例：`--` 之后的必需参数、被 `--grep`/`-n` 吞作取值的必需参数、不带 `--no-optional-locks` 的 `git status`，以及 codex 实际发来的 `"…\pwsh.exe" -Command '…'` 原文）；`cargo test --example worker_probe` 2 条（上面的测试桩记录）。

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

日期 2026-12-11。机器：本机 Windows 11。脚本：`scripts/exp5-block.ps1 <名称> "<agent 命令>"`，三个主力并行跑，各约 9 分钟。客户端 `acp_probe`（主会话策略：权限全批准），脚本设 `RUST_LOG=info,ely=debug`。

步骤（任一不满足即抛错，退出码 1）：

1. 名称只允许小写字母、数字和 `-`。断言没有正在运行的 `block-<名称>.ps1`，再删除上一轮的目录和日志，重建目录。写入 `block-<名称>.ps1`：记下开始时间（UTC），`Start-Sleep -Seconds 480`，生成随机 nonce，把 nonce、开始时间、结束时间写入 `blocked.txt`，打印 `NONCE <nonce>`。
2. 新会话 prompt：前台运行 `powershell -NoProfile -ExecutionPolicy Bypass -File block-<名称>.ps1`，超时 600000 ms，不要放后台，然后只回 nonce。
3. `acp_probe` 超过 900 秒未退出则结束其进程树并抛错；退出码须为 0（回合以 EndTurn 结束）。
4. 断言回合结束后没有残留的 `block-<名称>.ps1` 进程，`blocked.txt` 存在且结束−开始 ≥ 480 秒，回答含该 nonce。nonce 只说明命令跑完且 agent 看到了结果，不证明前台执行。
5. 前台的证据：从日志取 kind 为 Execute、raw_input 命令字段（`command` 或 `CommandLine`）含 `block-<名称>.ps1` 的工具调用，断言其中一个的首条日志早于脚本开始时间，且 `Completed` 晚于脚本结束时间，即同一次调用覆盖了命令完整的运行区间。计时不依赖 agent 何时发出 Pending、InProgress；放到后台的调用会在脚本结束前 `Completed`，不通过。

结果（UTC，最终脚本，三者并行）：

| agent | 覆盖命令的工具调用 | 超时参数 | 调用首条日志 → Completed | 脚本开始 → 结束 | 回合 | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
| claude | Terminal，`powershell … -File block-claude.ps1` | `timeout: 600000`（prompt 要求） | 02:04:52.243 → 02:12:53.692 | 02:04:53.574 → 02:12:53.589，480 s | 487 s，EndTurn | 通过 |
| codex | `Start-Process powershell … block-codex.ps1` + `Wait-Process -Timeout 600` | agent 自写 600 s 等待 | 02:06:12.936 → 02:14:13.420 | 02:06:13.302 → 02:14:13.304，480 s | 569 s，EndTurn | 通过 |
| agy | `powershell … -File block-agy.ps1` | `NotificationTimeoutSeconds: 600`，`WaitMsBeforeAsync: 10000`，`IsDaemon: false` | 02:04:57.752 → 02:12:58.228 | 02:04:58.169 → 02:12:58.177，480 s | 494 s，EndTurn | 通过 |

回答含 nonce（75bfeec5、0457f673、130fc2eb）。codex 另有两次候选调用被第 5 步排除：`Get-Content` 读脚本（0.25 s 即 Completed），`[System.Diagnostics.Process]` 包装（Failed，未 Completed）。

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

日期 2026-12-11。机器：本机 Windows 11。客户端：`core/examples/config_probe.rs`（`config_probe <目录> [--set <配置项>=<值>]... -- <agent 命令>`）。脚本：`scripts/exp6-config.ps1 -Agent <claude|codex|agy> -Model <值> -Effort <值>`；`-Session <id>` 跳过运行，只核对已有会话的记录；`-Records <目录>` 指定记录根目录（默认用户目录）。agy 会话库由 `scripts/exp6-agy.py` 复制到仓库 `.tmp/` 后按 protobuf 字段解析。反例回归由 `scripts/exp6-test.py` 在 `.tmp/` 生成样本并验证。

步骤（任一不满足即抛错，退出码 1）：

1. `initialize`、`session/new`，记录全部配置项的 id、类别、当前值和可选值。
2. 按参数 `session/set_config_option` 设模型和强度；断言响应里该配置项的当前值等于设定值。
3. 跑一轮 prompt「Reply with only OK.」，断言以 EndTurn 结束，打印会话 id；脚本校验会话 id 仅含 `[A-Za-z0-9-]`。
4. 按会话 id 读 agent 自己落盘的记录，期望值全部由设定参数推出（不接受独立的期望值参数）：
   - claude：`~/.claude/projects/**/<id>.jsonl`。每条 `api-request` 的 `params.model` 等于设定模型、`params.output_config.effort` 等于强度；每条 `assistant` 回复的 `message.model`（API 返回值）等于设定模型。
   - codex：`~/.codex/sessions/**/rollout-*-<id>.jsonl`。每条 `turn_context` 必须带非空字符串 `turn_id`，`model`、`effort` 等于设定值，且同一 `turn_id` 有 completed 的 assistant 回复、`output_tokens > 0` 的 `token_usage_record` 和 `task_complete`；每条带 reasoning 的 `configuration_update` 的 `reasoning.effort` 等于强度。
   - agy：`~/.gemini/antigravity-cli/log/*.log` 里该会话的 `Switching model in session <id> to: <名称> (enum: <枚举>)` 命中须全部落在同一日志文件内，取最后一条；名称末尾的 `(<强度>)` 按不区分大小写匹配（`thought_level` 为小写 `low`，显示名为 `(Low)`）。`exp6-agy.py` 将 `conversations/<id>.db` 及同名 `-wal`（如有）复制到仓库 `.tmp/` 下的临时目录再用普通路径打开，读完删除副本，不在仓库外创建 `-shm`/`-wal` 辅助文件。每行 `gen_metadata` 按 protobuf 字段取值（字段位置由实测样本对照得出：3.28 请求模型，1.19 模型，1.20 键值表里的 `model_enum`，1.21 显示名，每个须恰好出现 1 次）：请求模型等于 `<模型>-<强度>`，模型等于设定模型，枚举与显示名等于日志里的值。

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

反例与回归（`python -I scripts/exp6-test.py` 11 项全通过，失败用例均退出码 1）：

- 真实会话反例：不设配置项的默认会话、设错模型或强度、codex 设 `model=gpt-nope`（`Invalid params`），均退出码 1。
- 回归脚本 `scripts/exp6-test.py`：
  - agy 路径含 `#` 的 WAL 库通过校验，且源目录前后文件列表一致（未在源目录生成 `-shm`/`-wal`）。
  - agy 设 Carbon Low 对 Carbon High 记录失败；重复 `model_enum` 报 `expected 1 model_enum, found 2`；切换日志跨 2 个文件报 `span 2 log files`。
  - codex 缺 `turn_id` 报 `turn_context missing turn_id`；模型不符失败；通配符 `-Session *` 报 `invalid session id`。
  - claude 有效样本通过，模型不符失败。

发现：

- 配置项 id 各家不同（`effort`、`reasoning_effort`、`thought_level`），按类别 `model`、`thought_level` 取，不按 id。
- 可选强度随模型变：agy 从 neon 切到 carbon 后，`thought_level` 的可选值少了 xhigh。设模型后要用 set 响应里的新列表刷新强度选项。
- 观察：claude 的 `model` 列表同时含别名（`default`、`sonnet`、`opus`）与具体模型 id（`claude-sonnet-5`、`claude-opus-5`）；别名会由 agent 解析为最新小版本（如 `default` → `claude-opus-5-5`，`sonnet` → `claude-sonnet-5-5`）。
- codex 记录的是请求侧设置，rollout 里没有 API 返回的模型名；claude 的 transcript 有。agy 的强度并入模型变体（`gemini-4-carbon-low`、枚举 M438）。
- 记录位置在各 agent 的用户目录，脚本只读并把 SQLite 库复制到仓库 `.tmp/` 内再打开。
