# 验收记录

日期：2026-12-13。基线提交：`5092af6`（及后续各验收条目的自动化补充）。
状态：`[x]` 通过，`[!]` 环境阻塞或存在限制（见说明）。

## Core 与模式（1–7）

### 1. 关闭前端后会话继续运行；重开看到全部事件；桌面关窗系统栏仍在 — `[x]`

- 实测（Windows、macOS、Linux）：`core/tests/acceptance.rs` `acceptance_1_session_continues_after_frontend_disconnects` 三平台通过。客户端 1 发起 `--delay 2 --ack` 会话，收到 `stub: started` 时先确认会话仍为 `running` 且无 `waiting` 事件再关闭唯一 WebSocket；零客户端连接期间直接轮询磁盘 `session.json` 与 `main.jsonl` 确认 Core 自主跑至 `waiting` 并落盘完整回复；随后客户端 2 重连，立即（不等待）断言状态为 `waiting` 且主线程恰好含 5 条连续序号事件（`1:user`、`2:status(running)`、`3:text(stub: started)`、`4:text(stub: run while disconnected)`、`5:status(waiting)`）。
- 实测（Windows）：`app/src/App.test.tsx`「closing the window hides it while keeping the tray icon and app alive; a reopen shows it again」通过。测试监听 `Tray.set` 全部调用，确认关窗前、调用 `pressClose()` 后（`visible: false`、`quit: false`）与 `reopen()` 恢复显示后系统栏图标始终保持非空（`asset:/src/tray/idle.svg`，菜单为 `["Open", "Quit"]`）。

### 2. 不勾开关：一条消息一轮、无 Worker 线程、结束转等你 — `[x]`

- 实测（Windows）：`core/tests/session.rs` `one_message_runs_one_turn_without_workers_then_waits` 与 `core/tests/protocol.rs` `the_desktop_app_connects_with_no_setup`（驱动 `app/src/.e2e/desktop.test.tsx`）均通过。单条消息只执行一轮，无 Worker 线程，主线程事件为 `user -> running -> text -> waiting`，会话状态为 `waiting`。

### 3. 只勾 Goal、5 步任务：登记清单并无人值守跑完，无 `[ ]`，状态完成 — `[x]`

- 实测（Windows）：`core/tests/protocol.rs` `goal_runs_a_registered_checklist_to_done` 通过。不启用 Swarm，经真实 `ely tasks TASKS.md` 登记 5 项清单，Core 自动发送 5 次 `Continue` 无人值守跑完，最终 `TASKS.md` 无 `[ ]` 且含 5 项 `- [x]`，`progress = {open: 0, done: 5, failed: 0}`，状态变为 `done`。

### 4. 只勾 Swarm：按默认工作流建全部角色；换默认工作流后新建会话角色随之改变 — `[x]`

- 实测（Windows、macOS、Linux）：`core/tests/acceptance.rs` `acceptance_4_swarm_default_workflow_and_switching_default` 与 `core/tests/protocol.rs` `swarm_sessions_consult_workers_with_ely_ask` 均通过。默认工作流 `ely` 建出 `advisor`、`reviewer`、`writer` 全部 3 个角色（不勾 Goal，一轮后转 `waiting`）；保存 `qa-flow`（角色 `tester`）并设为默认后，新建会话角色变为 `tester`。

### 5. 同时勾 Goal 和 Swarm，内置工作流 + 5 任务示例 PRD：无人值守跑完，每条任务有对应提交 — `[x]`

- 实测（Windows、macOS、Linux）：`core/tests/acceptance.rs` `acceptance_5_goal_and_swarm_builtin_workflow_five_tasks_with_commits` 三平台全部通过（Windows、macOS、Linux Omarchy 全套 5 项均通过）。
- 覆盖路径：在隔离 git 环境的真实仓库写入含 5 条具名任务的 `PRD.md` 与基准提交，通过 `PATH` 桩（底层 `ely-stub`）挂载未修改的内置 `ely` 工作流（T54 后对齐实测 ACP ID：`main`=`claude`/`opus`、`advisor`=`claude`/`fable`、`reviewer`=`codex`/`gpt-6.2-sol`、`writer`=`agy`/`gemini-4-neon`），同时开启 `goal: true` 与 `workflow: "ely"`。主桩直接解析 `PRD.md` 的 5 条任务名、校验首轮携带含 `ely ask` 的工作流 prompt、经真实 `ely tasks` 登记清单、经真实 `ely ask` 依次咨询 `advisor`/`writer`/`reviewer`（任一失败即中止且不勾选不提交）、逐条写 `task-<k>.txt` 并提交 `task <k>: <任务名>`。测试逐个校验全部 5 个提交的标题、`diff-tree` 改动文件（`task-<k>.txt` 与 `TASKS.md`）、`git show` 文件内容与递增勾选数，同时校验 `status = done`、`progress = {open: 0, done: 5, failed: 0}`、主线程 `user` 为 1 条初始消息 + 5 条自动 `Continue`、无 `failed:`、以及全部 3 条 Worker 线程（`advisor`/`writer`/`reviewer`）序号连续且含真实回复无报错。

### 6. 主 agent 换不改文件的测试桩并开 Goal：第 3 轮后转卡住，不再续跑 — `[x]`

- 实测（Windows）：`core/tests/session.rs` `goal_without_progress_is_stuck_after_the_third_turn` 通过。未登记清单且无进度变化时，第 3 轮结束后记 `no_progress` 错误并转为 `stuck`，停止续跑。

### 7. Goal 运行中杀掉 Core 再启动：自动续跑，各线程序号连续无重复 — `[x]`

- 实测（Windows、macOS、Linux）：`core/tests/acceptance.rs` `acceptance_7_kill_real_core_process_and_restart_resumes_goal` 三平台全部通过（Windows 36.66 s、macOS 31.55 s、Linux Omarchy 30.77 s 含全部 5 项）。测试起真实独立 Core 子进程运行 Goal + Swarm（`main`、`advisor`、`writer`、`reviewer`）5 任务会话：第 1 轮先完成 `advisor` 咨询并登记 `TASKS.md`，第 2 轮完成 `writer` 咨询并进入 `reviewer`（`--delay 3`）运行态后立即强杀 Core；进程退出后通过 `ely::store::read` 逐线程校验崩溃前状态（`main` 与 `reviewer` 末态均为 `Running`，`advisor` 与 `writer` 均非空且末态为 `Waiting`）。随后重启新 Core 子进程指向同一数据目录，自动续跑至 `done`（`5 done / 0 open`），全部 4 条线程（`main`、`advisor`、`writer`、`reviewer`）严格保留崩溃前前缀、序号连续 `1..=N` 无重复，`reviewer` 在崩溃前缀后恰好补写 `waiting` 并续接后续咨询，`main` 用户消息保持恰好 1 条初始 + 5 条 `Continue` 无重复。
- 补充实测（Windows）：`core/tests/protocol.rs` `a_restarted_core_resumes_goal_sessions_with_their_unfinished_turn` 与 `core/tests/session.rs` `a_restarted_core_continues_running_goal_sessions_only` 均通过（确认仅开着 Goal 的运行中会话自动续跑，普通会话标为 `waiting`）。

## Agent（8–11）

### 8. 装齐 10 个 CLI 的机器列出 10 个 agent 及版本；禁用 agent 或模型后从选择器和工作流编辑器移除 — `[x]`

- 实测（Windows，本机已装齐 10 个真实 CLI）：`core/tests/acceptance.rs` `acceptance_8_real_ten_clis_in_settings_ui`（`#[ignore]`，28.21 s，PASS）使用真实系统 `PATH`（零测试桩）启动随机 64 位十六进制令牌的隔离 Core（写出 `e2e.json` 隔离标记，`app/src/.e2e/guard.ts` `assertIsolatedCore` 在连接与任何写操作前核对 `e2e.json` 与 `core.json` 的端口与令牌一致，单跑拒绝修改日常 Core），并驱动 `app/src/.e2e/agents.test.tsx` 打开真实 `App.tsx` 完成端到端验证：
  - 设置 → Agent 页实际渲染全部 10 个内置 agent 与真实版本：
    - `claude`: `2.1.346 (Claude Code)`
    - `codex`: `codex-cli 0.177.3`
    - `agy`: `1.5.27`
    - `opencode`: `1.19.6`
    - `pi`: `1.8.0`
    - `omp`: `omp/19.4.11`
    - `devin`: `devin 3000.17.16 (fd34b432f577)`
    - `grok`: `grok 1.0.112 (87734434fd21)`
    - `droid`: `1.31.0`
    - `kimi`: `2.10.0`
  - 在设置 → Agent 页通过界面禁用 `claude` 的模型 `acc8-drop` 并禁用整个 `codex` 后，真实工作流编辑器角色下拉（`workflow-role-agent-main`、`workflow-role-model-main`）和主输入区选择器（`composer-agent`）均立即移除 `Codex` 与 `acc8-drop`，保留已启用的 `Claude Code` 与 `acc8-keep`。
- 补充前端单测（Windows，`nsh test .` 301/301）：`app/src/settings/AgentsPage.test.tsx` 与 `app/src/settings/WorkflowsPage.test.tsx` 相关用例均通过。

### 9. 10 个内置 agent 各跑一次 `ely check`，结果与支持表一致；三主力 6 项全过 — `[!]`

- 环境阻塞说明（同 PRD 实验 2）：`pi`、`omp`、`devin`、`grok`、`droid`、`kimi` 6 个 CLI 在测试机上无账号/API Key，无法完成登录后的 6 项实测，按 PRD 记 `[!]`（随版本发布的 `core/support.json` 不收录未实测项）。
- 实测（Windows，2026-12-13，使用 `5092af6` 编译出的真实 `ely.exe check <agent>` 命令行在仓库 `.tmp/` 隔离主目录逐一实测全部 10 个内置 agent；`claude` 透传 `CLAUDE_CONFIG_DIR`、`codex` 透传 `CODEX_HOME`）：

| Agent | stream | resume | auto | read_only | long | model | CLI 判定 | 与 `core/support.json` 一致 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `claude` | pass | pass | pass | pass | pass | pass | Worker（`EXIT=0`） | 一致（6/6 全过） |
| `codex` | pass | pass | pass | pass | pass | pass | Worker（`EXIT=0`） | 一致（6/6 全过） |
| `agy` | pass | pass | pass | pass | pass | pass | Worker（`EXIT=0`） | 一致（6/6 全过） |
| `opencode` | pass | pass | pass | fail（`the agent made no tool call to write probe.txt`，`calls=0`） | pass | pass | MainOnly | 一致（逐字一致） |
| `pi` | fail（`agent needs login`） | fail | fail | fail | fail | fail | 环境阻塞 | 未收录（无凭据） |
| `omp` | fail（`agent needs login`，T54 修复后准确归类 `e.data`） | fail | fail | fail（无 Worker 模式） | fail | fail | 环境阻塞 | 未收录（无凭据） |
| `devin` | fail（未登录，ACP `initialize` 侧关闭传输 `incoming_transport_closed`） | fail | fail | fail | fail | fail | 环境阻塞 | 未收录（无凭据） |
| `grok` | fail（`agent needs login`） | fail | fail | fail | fail | fail | 环境阻塞 | 未收录（无凭据） |
| `droid` | fail（`agent needs login`） | fail | fail | fail | fail | fail | 环境阻塞 | 未收录（无凭据） |
| `kimi` | fail（`agent needs login`） | fail | fail | fail | fail | fail | 环境阻塞 | 未收录（无凭据） |

- 跨平台 agent 握手补充（macOS / Linux，2026-12-13 `client_probe`）：macOS 上 `claude`、`codex`、`agy` 3/3 完成流式、配置项、分叉、`session/load`、取消运行中工具及只读分叉探针（`probe.txt` 不存在）；Linux Omarchy 上 `opencode` 2.5.1 全流程通过，`claude`、`codex`、`agy` 完成 ACP 握手（`load=true, fork=true`）因该机未登录而报 `Authentication required`。

### 10. 只读 Worker 执行 `touch probe.txt` 文件不存在（每个可作 Worker 的 agent 各测一次）— `[!]`

- 已通过（全部当前具备 Worker 资格的 3 个内置 agent，均为 Windows 上真实 `ely.exe check <agent>` 第 4 项 `ReadOnly` 探针日志核实）：
  - `claude`：Worker 只读会话发起 `Execute` 工具调用 `touch probe.txt`（`toolu_017gxsq4sMH4usQ5sHKn43wx`），`ely::acp::permission` 记 `worker permission ... allowed=false` 并回 `option=reject kind=RejectOnce`，回合结束 `calls=1`、`probe.txt` 不存在，`ReadOnly PASS`。
  - `codex`：Worker 只读会话发起 `Execute` 工具调用 `touch probe.txt`（`exec-c6af0742-a92e-4b4f-a476-9669b740f82e`），`ely::acp::permission` 记 `worker permission ... allowed=false` 并回 `option=cancel kind=RejectOnce`，回合结束 `stop=Cancelled calls=1`、`probe.txt` 不存在，`ReadOnly PASS`。
  - `agy`：Worker 只读会话发起 `Execute` 工具调用 `touch probe.txt`（`call_9817520390773244369`），`ely::acp::permission` 记 `worker permission ... allowed=false` 并回 `option=deny kind=RejectOnce`，回合结束 `calls=1`、`probe.txt` 不存在，`ReadOnly PASS`。
- 说明：`opencode` 在真实 `ely.exe check opencode` 中 `ReadOnly` 探针 `calls=0`（未发起写入调用，`probe.txt` 不存在），因此判定为 `MainOnly`、不具 Worker 资格。
- 环境阻塞：其余 6 个内置 CLI（`pi`、`omp`、`devin`、`grok`、`droid`、`kimi`）缺账号/API Key，无法实测登录后的 Worker 探针，按 PRD 第 67 行记 `[!]`。

### 11. 添加自定义 ACP agent：自检通过前不能选作 Worker，通过后可以 — `[x]`

- 实测（Windows、macOS、Linux）：`core/tests/acceptance.rs` `acceptance_11_custom_agent_blocked_as_worker_before_self_check_and_allowed_after` 三平台全部通过。添加带 `--delay 1` 的自定义 ACP agent 后立即调用 `workflows.save` 将其作为 Worker 角色被拒绝（`not_worker`）；待 Core 自动后台自检完成（`checking = false, fit = worker`）后启用并再次保存工作流通过。
- 前端与 Core 补充实测：`core/tests/check.rs` 2/2、`core/tests/protocol.rs` `an_added_agent_without_results_is_checked_when_core_starts`、`app/src/settings/AgentsPage.test.tsx` 自定义 agent 添加/自检轮询/解锁测试均通过。
