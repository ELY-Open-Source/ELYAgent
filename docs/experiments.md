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
