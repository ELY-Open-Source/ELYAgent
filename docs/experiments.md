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
