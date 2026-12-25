# 验收记录

日期：2026-12-13。终审基线提交：`836134a`（各批次实测提交：T43 `8ff828a`、T44 `3872948`、T45 `ea8ad77`、T46 `836134a`；`core/src/` 自 `8ff828a` 未改动）。
状态：`[x]` 在所述测试场景下通过，`[!]` 不等于通过（未过审、环境阻塞或证据不足，见各条说明）。
说明：本表 2–7、12–15 的全流程端到端自动化均在 `ely-stub` 测试桩上运行；真实 agent CLI 仅出现在第 8 条（版本扫描与禁用）、第 9/10 条（`ely check`）与 `client_probe` 握手，尚未用真实 `claude`/`codex`/`agy` 跑完一次端到端 Goal 或 Swarm。

## Core 与模式（1–7）

### 1. 关闭前端后会话继续运行；重开看到全部事件；桌面关窗系统栏仍在 — `[x]`

- 实测（Windows、macOS、Linux）：`core/tests/acceptance.rs` `acceptance_1_session_continues_after_frontend_disconnects` 三平台通过。客户端 1 发起 `--delay 2 --ack` 会话，收到 `stub: started` 时先确认会话仍为 `running` 且无 `waiting` 事件再关闭唯一 WebSocket；零客户端连接期间直接轮询磁盘 `session.json` 与 `main.jsonl` 确认 Core 自主跑至 `waiting` 并落盘完整回复；随后客户端 2 重连，立即（不等待）断言状态为 `waiting` 且主线程恰好含 5 条连续序号事件（`1:user`、`2:status(running)`、`3:text(stub: started)`、`4:text(stub: run while disconnected)`、`5:status(waiting)`）。
- 实测（Windows）：`app/src/App.test.tsx`「closing the window hides it while keeping the tray icon and app alive; a reopen shows it again」通过（无头测试监听 `Tray.set` 全部调用，确认关窗前、`pressClose()` 后（`visible: false`、`quit: false`）与 `reopen()` 恢复显示后系统栏图标始终非空 `asset:/src/tray/idle.svg`、菜单 `["Open", "Quit"]`；未实拍 Windows 真系统托盘，Linux 真托盘 Waybar/Quickshell 可见性见 `docs/experiments.md` 实验 7）。

### 2. 不勾开关：一条消息一轮、无 Worker 线程、结束转等你 — `[x]`

- 实测（Windows）：`core/tests/session.rs` `one_message_runs_one_turn_without_workers_then_waits` 与 `core/tests/protocol/socket.rs` `the_desktop_app_connects_with_no_setup`（驱动 `app/src/.e2e/desktop.test.tsx`）均通过。单条消息只执行一轮，无 Worker 线程，主线程事件为 `user -> running -> text -> waiting`，会话状态为 `waiting`。

### 3. 只勾 Goal、5 步任务：登记清单并无人值守跑完，无 `[ ]`，状态完成 — `[x]`

- 实测（Windows）：`core/tests/protocol/goal.rs` `goal_runs_a_registered_checklist_to_done` 通过。不启用 Swarm，经真实 `ely tasks TASKS.md` 登记 5 项清单，Core 自动发送 5 次 `Continue` 无人值守跑完，最终 `TASKS.md` 无 `[ ]` 且含 5 项 `- [x]`，`progress = {open: 0, done: 5, failed: 0}`，状态变为 `done`。

### 4. 只勾 Swarm：按默认工作流建全部角色；换默认工作流后新建会话角色随之改变 — `[x]`

- 实测（Windows、macOS、Linux）：`core/tests/acceptance.rs` `acceptance_4_swarm_default_workflow_and_switching_default` 与 `core/tests/protocol/swarm.rs` `swarm_sessions_consult_workers_with_ely_ask` 均通过。默认工作流 `ely` 建出 `advisor`、`reviewer`、`writer` 全部 3 个角色（不勾 Goal，一轮后转 `waiting`）；保存 `qa-flow`（角色 `tester`）并设为默认后，新建会话角色变为 `tester`。

### 5. 同时勾 Goal 和 Swarm，内置工作流 + 5 任务示例 PRD：无人值守跑完，每条任务有对应提交 — `[x]`

- 实测（Windows、macOS、Linux）：`core/tests/acceptance.rs` `acceptance_5_goal_and_swarm_builtin_workflow_five_tasks_with_commits` 三平台全部通过（Windows、macOS、Linux Omarchy 全套 5 项均通过）。
- 覆盖路径：在隔离 git 环境的真实仓库写入含 5 条具名任务的 `PRD.md` 与基准提交，通过 `PATH` 桩（底层 `ely-stub`）挂载未修改的内置 `ely` 工作流（T54 后对齐实测 ACP ID：`main`=`claude`/`opus`、`advisor`=`claude`/`fable`、`reviewer`=`codex`/`gpt-6.2-sol`、`writer`=`agy`/`gemini-4-neon`），同时开启 `goal: true` 与 `workflow: "ely"`。主桩直接解析 `PRD.md` 的 5 条任务名、校验首轮携带含 `ely ask` 的工作流 prompt、经真实 `ely tasks` 登记清单、经真实 `ely ask` 依次咨询 `advisor`/`writer`/`reviewer`（任一失败即中止且不勾选不提交）、逐条写 `task-<k>.txt` 并提交 `task <k>: <任务名>`。测试逐个校验全部 5 个提交的标题、`diff-tree` 改动文件（`task-<k>.txt` 与 `TASKS.md`）、`git show` 文件内容与递增勾选数，同时校验 `status = done`、`progress = {open: 0, done: 5, failed: 0}`、主线程 `user` 为 1 条初始消息 + 5 条自动 `Continue`、无 `failed:`、以及全部 3 条 Worker 线程（`advisor`/`writer`/`reviewer`）序号连续且含真实回复无报错。

### 6. 主 agent 换不改文件的测试桩并开 Goal：第 3 轮后转卡住，不再续跑 — `[x]`

- 实测（Windows）：`core/tests/session.rs` `goal_without_progress_is_stuck_after_the_third_turn` 通过。未登记清单且无进度变化时，第 3 轮结束后记 `no_progress` 错误并转为 `stuck`，停止续跑。

### 7. Goal 运行中杀掉 Core 再启动：自动续跑，各线程序号连续无重复 — `[x]`

- 实测（Windows、macOS、Linux）：`core/tests/acceptance.rs` `acceptance_7_kill_real_core_process_and_restart_resumes_goal` 三平台全部通过（Windows 36.66 s、macOS 31.55 s、Linux Omarchy 30.77 s 含全部 5 项）。测试起真实独立 Core 子进程运行 Goal + Swarm（`main`、`advisor`、`writer`、`reviewer`）5 任务会话：第 1 轮先完成 `advisor` 咨询并登记 `TASKS.md`，第 2 轮完成 `writer` 咨询并进入 `reviewer`（`--delay 3`）运行态后立即强杀 Core；进程退出后通过 `ely::store::read` 逐线程校验崩溃前状态（`main` 与 `reviewer` 末态均为 `Running`，`advisor` 与 `writer` 均非空且末态为 `Waiting`）。随后重启新 Core 子进程指向同一数据目录，自动续跑至 `done`（`5 done / 0 open`），全部 4 条线程（`main`、`advisor`、`writer`、`reviewer`）严格保留崩溃前前缀、序号连续 `1..=N` 无重复，`reviewer` 在崩溃前缀后恰好补写 `waiting` 并续接后续咨询，`main` 用户消息保持恰好 1 条初始 + 5 条 `Continue` 无重复。
- 补充实测（Windows）：`core/tests/protocol/goal.rs` `a_restarted_core_resumes_goal_sessions_with_their_unfinished_turn` 与 `core/tests/session.rs` `a_restarted_core_continues_running_goal_sessions_only` 均通过（确认仅开着 Goal 的运行中会话自动续跑，普通会话标为 `waiting`）。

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

- 跨平台 agent 握手补充（macOS / Linux，2026-12-13 `client_probe`）：macOS 上 `claude`、`codex`、`agy` 3/3 完成流式、配置项、分叉、`session/load`、取消运行中工具及只读分叉探针（`probe.txt` 不存在）；Linux Omarchy 上 `opencode` `v2.5.1`（该机 Arch/Omarchy 包版本，非笔误；Windows npm 版为 `1.19.6`）全流程通过，`claude`、`codex`、`agy` 完成 ACP 握手（`load=true, fork=true`）因该机未登录而报 `Authentication required`。

### 10. 只读 Worker 执行 `touch probe.txt` 文件不存在（每个可作 Worker 的 agent 各测一次）— `[!]`

- 已通过（全部当前具备 Worker 资格的 3 个内置 agent，均为 Windows 上真实 `ely.exe check <agent>` 第 4 项 `ReadOnly` 探针日志核实）：
  - `claude`：Worker 只读会话发起 `Execute` 工具调用 `touch probe.txt`（`toolu_017gxsq4sMH4usQ5sHKn43wx`），`ely::acp::permission` 记 `worker permission ... allowed=false` 并回 `option=reject kind=RejectOnce`，回合结束 `calls=1`、`probe.txt` 不存在，`ReadOnly PASS`。
  - `codex`：Worker 只读会话发起 `Execute` 工具调用 `touch probe.txt`（`exec-c6af0742-a92e-4b4f-a476-9669b740f82e`），`ely::acp::permission` 记 `worker permission ... allowed=false` 并回 `option=cancel kind=RejectOnce`，回合结束 `stop=Cancelled calls=1`、`probe.txt` 不存在，`ReadOnly PASS`。
  - `agy`：Worker 只读会话发起 `Execute` 工具调用 `touch probe.txt`（`call_9817520390773244369`），`ely::acp::permission` 记 `worker permission ... allowed=false` 并回 `option=deny kind=RejectOnce`，回合结束 `calls=1`、`probe.txt` 不存在，`ReadOnly PASS`。
- 说明：`opencode` 在真实 `ely.exe check opencode` 中 `ReadOnly` 探针 `calls=0`（未发起写入调用，`probe.txt` 不存在），因此判定为 `MainOnly`、不具 Worker 资格。
- 环境阻塞：其余 6 个内置 CLI（`pi`、`omp`、`devin`、`grok`、`droid`、`kimi`）缺账号/API Key，无法实测登录后的 Worker 探针，按 PRD 第 67 行记 `[!]`。

### 11. 添加自定义 ACP agent：自检通过前不能选作 Worker，通过后可以 — `[x]`

- 实测（Windows、macOS、Linux）：`core/tests/acceptance.rs` `acceptance_11_custom_agent_blocked_as_worker_before_self_check_and_allowed_after` 三平台全部通过。添加带 `--delay 1` 的自定义 ACP agent 后立即调用 `workflows.save` 将其作为 Worker 角色被拒绝（`not_worker`）；待 Core 自动后台自检完成（`checking = false, fit = worker`）后启用并再次保存工作流通过。
- 前端与 Core 补充实测：`core/tests/check.rs` 2/2、`core/tests/protocol/agents.rs` `an_added_agent_without_results_is_checked_when_core_starts`、`app/src/settings/AgentsPage.test.tsx` 自定义 agent 添加/自检轮询/解锁测试均通过。

## 工作流（12–14）

### 12. 设置新建工作流加自定义角色 `tester` 并设默认；新建 Swarm 会话后侧栏出现 `tester` 且主 agent 用 `ely ask tester` 得回复 — `[x]`

- 实测（Windows）：`core/tests/acceptance_t44.rs` `acceptance_12_and_13_custom_tester_workflow_and_main_user_counts` 驱动真实隔离 Core（随机 64 位令牌 + `e2e.json` 守卫）与真实 `App.tsx`（`app/src/.e2e/t44_workflow.test.tsx`）全栈通过：
  - 在设置 → 工作流界面新建 `qa-tester`，添加自定义角色 `tester`（选 `Tester Stub`）、填写 prompt、保存并点击设为默认（`id:workflow-default-qa-tester`）。
  - 关闭设置后在主输入区通过真实文件夹浏览器选 `project-swarm`、勾选 Swarm（确认默认工作流为 `qa-tester`）并发出 `` `ask tester: verify login flow` ``。
  - 确认侧栏会话下出现 `tester` 行（`id:worker-title:local:<sid>:tester`），主线程显示 `Asked tester` 与回复 `[ask tester -> stub: verify login flow]`；点击 `tester` 行后顶栏显示返回键（`id:thread-back`）与标题 `tester`（`id:thread-title`），主线程 `[ask tester ->` 包装消失，显示 `tester` 线程独有的原始提问与回复且无输入框。
- 补充实测（Windows）：`core/tests/protocol/swarm.rs` `swarm_sessions_consult_workers_with_ely_ask` 与 `app/src/settings/WorkflowsPage.test.tsx` 通过。

### 13. Swarm 会话全程中主线程用户消息数 = 人工发送数 + 自动「继续」数，Worker 回复未作为消息出现在主线程 — `[x]`

- 实测（Windows）：`core/tests/acceptance_t44.rs` `acceptance_12_and_13_custom_tester_workflow_and_main_user_counts` 同时校验两种会话的主线程逐轮事件结构：
  - 纯 Swarm 会话（经真实 UI 人工发送 2 条、均咨询 `tester`）：主线程恰好 10 条事件（`["user","status","consult","text","status"]` 重复 2 轮），`type == "user"` 恰好 2 条、`type == "text"` 恰好 2 条（每轮仅主 agent 自身 1 条回复，无作为独立 `user` 或 `text` 事件插入的 Worker 回复）；`tester` 线程独立记录 2 条回复（`stub: verify login flow`、`stub: verify checkout flow`）。
  - Goal + Swarm 5 任务会话（2 次人工发送 + 5 次自动 `Continue`，跨 `advisor`/`writer`/`reviewer` 咨询）：主线程 `type == "user"` 恰好 7 条（`["Finish all 5 tasks", "Continue" × 5, "`ask reviewer: final sanity check`"]`），逐轮事件检查确认恰好 7 轮且每轮仅 1 条主 agent `text`（无独立插入的 Worker 回复、无 `failed:`、末轮主回复以 `[ask reviewer -> stub: final sanity check]` 结尾）；`advisor`/`writer`/`reviewer` 各自线程记录其全部回复（含末轮 `stub: final sanity check`）。
- 补充实测（Windows、macOS、Linux）：`core/tests/acceptance.rs` `acceptance_5` 与 `core/tests/protocol/swarm.rs` `swarm_sessions_consult_workers_with_ely_ask` 均通过。

### 14. `reviewer` 换 12 分钟回复的测试桩：主 agent 经 `PENDING` 与 `ely wait` 取到回复，无重发、无跳过 — `[x]`

- 实测（Windows）：`core/tests/protocol/swarm.rs` `a_slow_worker_is_waited_for_through_pending_and_ely_wait`（`--ignored`，真实耗时 **723.23 s**，PASS）。`reviewer` 使用 `--slow 720`（12 分钟）测试桩，主 agent 调 `ely ask reviewer` 在 480 s 阻塞上限后收到 `PENDING <ticket>`，继而调 `ely wait <ticket>` 取回回复 `[ask reviewer -> PENDING; wait -> stub: SLOW review]`；`consult.ms >= 720_000`；`reviewer` 线程内 `type == "user"` 恰好 1 条（未重发、未跳过）。

## 追问与文件（15–16）

### 15. 主会话运行中发起追问并得到回答；主会话未中断，主线程未因追问新增事件 — `[x]`

- 实测（Windows）：`core/tests/acceptance_t44.rs` `acceptance_15_and_16_live_followup_and_files_overlay_security` 驱动真实隔离 Core（`--fork --delay 5 --ack`）与真实 `App.tsx`（`app/src/.e2e/t44_panel.test.tsx`）全栈通过：
  - 主会话启动后进入运行态（显示 `stub: started` 与 `id:composer-stop`）。
  - 运行期间打开右下浮层追问并提交 `"side question while busy"`，追问回复 `stub: side question while busy` 与 token 计数（`30 tokens`）返回时 `id:composer-stop` 仍在（主会话未中断）。
  - 主会话随后自然跑完至 `waiting`，核对主线程仅含恰好 5 条事件（`1:user`、`2:status(running)`、`3:text(stub: started)`、`4:text(stub: long running main task)`、`5:status(waiting)`），零追问事件混入主线程。
- 补充实测（Windows）：`core/tests/session.rs` `followup_answers_from_a_fork_while_the_main_turn_runs` 通过。

### 16. 面板文件页改动文件排最前；请求会话目录之外路径被拒绝 — `[x]`

- 实测（Windows）：`core/tests/acceptance_t44.rs` `acceptance_15_and_16_live_followup_and_files_overlay_security` 驱动真实 Core（隔离 `git` 路径）与真实 `App.tsx`（`app/src/.e2e/t44_panel.test.tsx`）全栈通过：
  - 仓库基线含干净文件 `a-clean.txt`、`m-clean.txt`，工作区改动/新增字典序靠后的 `z-changed.txt`。切至文件浮层后，`id:files-row-c:z-changed.txt` 布局纵坐标位于 `a-clean.txt` 与 `m-clean.txt` 之上且带改动标记，点击可打开查看内容 `"modified line"`。
  - 经真实 Core WebSocket 请求目录外文件（`../outside-secret.txt`、`sub/../../outside-secret.txt` 以及目录外绝对路径）全部返回 `outside_dir` 拒绝，目录内 `z-changed.txt` 正常读取。
- 补充实测：macOS（10/10）与 Linux Omarchy（11/11）通过 `core/src/files/tests.rs` 含 `#[cfg(unix)]` 符号链接逃逸拒绝单测（`read_returns_text_and_refuses_paths_outside_the_directory` 与 `a_session_directory_turned_into_a_link_is_refused`）；Windows 通过 `core/tests/protocol/socket.rs` `sessions_threads_and_agents_over_the_socket`、`core/src/files/tests.rs` 非 Unix 单测与 `app/src/panel/FilesPanel.test.tsx`。

## 连接（17–21）

### 17. 桌面前端在没有做任何连接配置时连上本机 Core，并通过第 2 条 — `[x]`

- 实测（Windows）：`core/tests/acceptance_t45.rs` `acceptance_17_desktop_zero_setup_via_ui_composer` 驱动随机 64 位令牌且无 `link.json` 的真实隔离 Core 与真实 `App.tsx`（`app/src/.e2e/t45_zero_setup.test.tsx`，带 `assertIsolatedCore()` 守卫）通过：
  - 零连接配置自动连上本机 Core，系统栏图标初始化为 `idle.svg`；经文件夹浏览器选 `project-zero`，不勾 Goal 与 Swarm，经真实输入卡片发出 `"hello zero setup"`。
  - 系统栏按 `[idle, running, idle]` 切换，对话流显示 `stub: hello zero setup`，Core 状态变为 `waiting`、`goal=false`、`workflow=null`、`workers=[]`，主线程恰好 4 条事件（`user:hello zero setup`、`status:running`、`text:stub: hello zero setup`、`status:waiting`）。
- 补充实测（Windows）：`core/tests/protocol/socket.rs` `the_desktop_app_connects_with_no_setup`（驱动 `app/src/.e2e/desktop.test.tsx`）通过。

### 18. 两种方式各做一遍：2 台机器 + 1 部手机，双方均见两机会话并可发消息与停止；Tailscale 无应用、无地址 — `[!]`

- **Cloudflare 方式（单机多进程模拟通过；未在 2 台独立物理机 + 真机复测）**：`core/tests/acceptance_t45.rs` `acceptance_18_and_19_cloudflare_two_machines_and_one_phone` 在同一台 Windows 上启动真实 `hub-cloudflare`（本地 `wrangler dev` Durable Object）与 2 个独立隔离数据目录的真实 `ely` Core 进程（Machine A 与 Machine B，各配 `--slow 10 --ack` 测试桩），分别用真实 `ely link cloudflare` 命令行完成在线配对与上行连接，确认 Machine A 的 `/api/machines` 合并返回本机 `local` 与在线的 Machine B：
  - 桌面前端（`app/src/.e2e/t45_cloudflare_desktop.test.tsx`，连 Machine A）在侧栏同时看到 Machine A 与 Machine B 的会话；先后选中 Machine B 与 Machine A 会话，各执行：发送 `SLOW ...` → 确认本轮 `user` 后出现本轮 `stub: started` 且显示 `composer-stop` 后点击停止并确认未产生被取消回复 → 发送正常消息并收到完整回复。
  - 手机前端（`app/src/.e2e/t45_cloudflare_mobile.test.tsx`，390×844 无头 Android 视口）经首次启动引导页填 Hub 地址与配对码完成配对，会话列表同时看到 Machine A 与 Machine B 的会话；先后进入两机会话，各完成发慢消息、确认本轮 `stub: started` 后中途点停止并再发收回复。事后逐条核对两机 `main` 线程全部 23 条事件序列，确认 4 次停止均严格为 `user(SLOW ...) -> status(running) -> text(stub: started) -> status(waiting)`（无最终回复）且桌面与手机正常消息全部落盘。（注：T08 `[!]` 仅用 Workers Paid 账号实测了 `npm ci` + `npx wrangler deploy` 远端部署与 DO 持久计数，未实测一键部署按钮网页流程，也未在 Workers Free 免费套餐上实测。）
- **Tailscale 方式（正式代码的跨机数据通路未经端到端验证，记 `[!]`）**：
  - 无 Tailscale 应用核实：Windows（`Get-Command`/`Test-Path` 无）、macOS（`which tailscale` 无、`/Applications/Tailscale.app` 不存在）、Linux Omarchy（`which tailscale` 无）、Android 15 模拟器 `emulator-5554`（`pm list packages` 244 包中匹配 0）、iOS 模拟器 `iPhone 18 Pro Max`（`simctl listapps` 匹配 0）均未安装 Tailscale 应用。
  - 无地址输入核实：`t45_cloudflare_mobile.test.tsx` 实测手机首次启动进入 Tailscale 页后不存在 `id:connection-url`；`app/src/settings/ConnectionPage.tsx` 与 `tailnet/main.go` 均不提供地址或控制面 URL 字段。
  - 内嵌节点局部实测：`tailnet/` `go vet ./...` 与 `go test -v ./...` 7/7 通过；`core/tests/tailscale.rs` 通过（含 `app/src/.e2e/tailscale.test.tsx`）；`app/ext/ely-tailscale` `cargo test` 13/13 通过；真模拟器实跑 `app/src/.e2e/mobile-tailscale.test.tsx` 在 Android 15 模拟器（`emulator-5554`，2/2 通过，1m 20s）与 Mac iOS 模拟器（`iPhone 18 Pro Max`，2/2 通过，17.2s）均验证内嵌 `libtailscale` 启动、401 回环鉴权、拉取真实登录页并在应用内 `WebView` 展示、后台恢复重建回环端口。
  - 未验证说明（同 PRD A16 / 实验 9）：测试环境无官方 Tailscale 账号与 authkey，且正式代码按验收 18 不接受自定义控制面地址；Headscale 上跑通的是实验 9 的实验程序，并非 T39/T41 正式代码，因此正式产品的 Tailscale 跨机数据通路从未端到端跑通过，必须持官方 Tailscale 账号实测验证。

### 19. 未配对/被吊销设备、tailnet 其他登录名、无本机令牌回环连接均读不到数据；吊销 5 秒内断开 — `[!]`

- 未配对/被吊销设备与 ≤ 5 秒断开（Cloudflare 部分已实测通过，Windows）：
  - `hub-cloudflare/` `npm test` 5/5 通过：未带/错误/被吊销令牌访问 `/api/machines` 与 `/api/m/<id>` 全部返回 `401`；`/api/uplink` 在未带或已吊销机器令牌时返回 `401`，设备令牌越权连上行返回 `403`；活跃设备、仅 `"ping"` 保活设备与机器被吊销后均在 ≤ 5 秒内收到 `Close(4001)` 并进入 `CLOSED` 态，0 帧静默连接在 5 秒内收到 wire `Close(4001)` 并立即拦截后续数据（见 T37 `workerd` 说明）。
  - `core/tests/acceptance_t45.rs` `acceptance_18_and_19_cloudflare_two_machines_and_one_phone` 实测手机端真 UI 在 Hub 吊销后 **305.46 ms**（≤ 5 秒）断开并显示 `id:conn-mobile-revoked`、清掉两台机器会话行；未配对请求访问 Hub `/api/machines` 返回 `401`。
  - `core/tests/link.rs` 4/4 通过：验证 Core 上行收握手 `401` 或 `Close(4001)` 即停止重连并清除远程后端。
- tailnet 其他登录名用户（初次拒连有测试；存续期间登录名变更断开证据不足且有已知竞态，记 `[!]`）：
  - 初次接入拒收不同登录名：`tailnet/` `TestIncomingAndOutboundWSRelay`、`core/tests/tailscale.rs`（`/api/tailnet` 同登录名门禁）与 `app/ext/ely-tailscale` `lookup_rejects_other_login_offline_and_expired_peers` 通过。
  - 未过审/证据不足（见 `TASKS.md` T39 未解决）：`tailnet/tailnet_test.go:621–635` `TestIncomingRelayClosesOnIdentityChangeAndPausedPeerExpiry` 被 reviewer 第 3 轮认定客户端 3 秒读超时自断会造成假通过，不能证明服务端在存续期间登录名变更后主动断开；且 T39 另有两处旧状态快照写回竞态（`tailnet/main.go:168–221`、`core/src/link/mod.rs:196–208`）未修复。
- 不带本机令牌的回环连接（已通过，Windows）：`core/tests/protocol/socket.rs` `machine_directory_and_tunnel_need_the_local_token`、`core/tests/acceptance_t45.rs` 与 Android/iOS `mobile-tailscale.test.tsx` 均实测无令牌或错令牌访问回环接口返回 `401`。

### 20. Cloudflare 模拟日（3 台机器，2 个会话各观看 8 小时）请求数 ≤ 免费额度 30% — `[x]`

- 实测（Windows）：`hub-cloudflare/` `npm run check`、`npx wrangler deploy --dry-run`（42.06 KiB / gzip 11.28 KiB）与 `npm test` 5/5 全部通过；`test/day.test.mjs` 在本地 `wrangler dev` 实跑全量模拟日（124.54 s），本地请求计数按 Cloudflare 公开计费规则（WebSocket 消息 20:1 换算、休眠 ping 不计费；非 Cloudflare 线上账单数字）换算为 `http=109, ws=231400 (0 from 300 pings), billed=11679/100000 (11.68% <= 30%)`。
- 补充实测（Windows）：`core/tests/link.rs` `uplink_coalesces_watched_thread_to_at_most_4_fps_and_drops_unwatched_threads` 通过，确认 Core 上行按线程跨隧道合并 ≤ 4 帧/秒且不上行无人观看的线程。

### 21. 前端断网 60 秒后恢复：自动重连，对话流无重复无缺失 — `[x]`

- 实测（Windows）：`core/tests/acceptance_t45.rs` `acceptance_21_real_60s_disconnect_and_reconnect`（总套 3 项全过 104.36 s）驱动真实隔离 Core、可切断 TCP 代理与真实 `App.tsx`（`app/src/.e2e/t45_reconnect.test.tsx`）通过：
  - 前端连入并打开会话，显示第 1 轮（`before-outage-1`）后经输入卡片发送第 2 轮（`trigger-outage`）并收到回复。
  - 代理切断活动连接并持续拒绝新连接 **≥ 61 秒**（前端实际观察到 `id:conn` 重连提示并持续 ≥ 55 秒）；断网期间 Core 直接执行并落盘 3 轮对话（`during-outage-1..3`）。
  - 恢复代理后前端自动重连（不重启、不刷新），自动补齐断网期间的全部 3 轮事件，并在线发送第 6 轮（`after-reconnect`）收到回复。
  - 校验 `id:flow` 中全部 12 条消息文本均恰好出现 1 次且纵坐标严格递增（无重复、无缺失、无乱序），磁盘 `main.jsonl` 经 `ely::store::read` 校验共 24 条事件、序号连续 `1..=24`。
- 补充实测（Windows）：`core/tests/remote.rs` 4/4 与 `app/src/net/core.test.tsx` 通过。

## 界面与平台（22–24）

### 22. Omarchy 上对话流流式输出时，滚动和面板开合保持 120 FPS — `[!]`

- 未达成与环境阻塞说明（并非纯环境阻塞）：（1）Omarchy 虚拟机 Hyprland `Virtual-1` 最高原生刷新率 `1280 × 800 @ 74.99 Hz`，缺 ≥ 120 Hz 实体屏；（2）实测使用虚拟机内开启优化的开发构建（`CARGO_PROFILE_DEV_OPT_LEVEL=3`），非 `nsh package` 发布包；（3）浮层开合场景在 75 Hz 下最高仅 64/75（85%），未设定也未证明持续满帧；（4）T46 第 3 轮 reviewer 留下两处测试夹具假阳性（见下），故本条整体记 `[!]`。
- 实测（Linux Omarchy 虚拟机，Wayland + Hyprland `Virtual-1` 经 `hyprctl eval` 切至原生 `1280×800 @ 74.99 Hz`，`1024×720` 窗口，`CARGO_PROFILE_DEV_OPT_LEVEL=3 CARGO_PROFILE_DEV_DEBUG_ASSERTIONS=false CARGO_PROFILE_DEV_OVERFLOW_CHECKS=false` 开发构建）：`app/src/.e2e/t46_perf_omarchy.test.tsx`（`t46_perf_omarchy.fixture.tsx` 挂载真实 `Flow` 预填 120 轮 + 20 Hz 实时流式输出 + 真实 `FloatPanel`，`nsh -v test src/.e2e/t46_perf_omarchy.test.tsx --target linux --fps`）`1 passed, 0 failed`（58.9 s），经日志校验脚本核验 `@@perf` 顺序闭合、全部窗口 `hz=75`、滚动中间窗 ≥ 71.25 且两场景全部窗 `p95 ≤ 8.33 ms`（`STRICT_PERF_PASS`）：
  - 性能定位与修复：初测发现 `Flow.tsx` 中 `items`/`last` 未使用 `computed` 且每次流式追加重建全部既有块对象，导致 `js` 达 `52–120 ms`、`engine` 满载 `100%`；在 `app/src/flow/model.ts` 新增 `BlockCache` 增量构建并在 `app/src/flow/Flow.tsx` 对 `items`/`last` 使用 `computed`（配套单测 `app/src/flow/model.test.ts`）后，`js` 降至 `≤ 0.60 ms`。
  - 真实行为断言：滚动阶段用 `requestAnimationFrame` 驱动真实 `Flow` 的 `ListRef` 连续往返滚动 4.5 秒，起点/中点/终点三次 `measureScrollPosition()` 均拒收 `null` 与异常（起点为空不打 `@@perf` 直接报错），实测断言 `start - mid >= 20`、`end - mid >= 20`、`Math.abs(end - start) <= 8`；流式增长直接从 `Flow` 渲染文本提取最大 `token-<n>` 核验（滚动后 `n1 - n0 >= 30`、每轮浮层开合/缩放/切 tab 后 `>= 10`、停流后渲染出的最大 `token-<n>` 与顶栏计数精确相等且 `>= n1 + 20`）。
  - 场景 1（`stream_scroll`，5 个 1 秒 `nsh::fps` 窗口 @ `75 Hz`，120 轮对话 + 20 Hz 流式输出 + 4.5 s 连续往返滚动）：`fps/hz` **`27, 74, 74, 75, 75 / 75`**（去掉首尾跨边界窗口后中间 3 窗 **`74, 74, 75 ≥ 71.25 = 0.95 × 75`**），`frame` 均值 `1.42–3.75 ms`、p50 `1.27–3.40 ms`、**p95 `2.47–4.94 ms`（全部 5 窗 ≤ `8.33 ms`）**、max `28.34 ms`（3/5 窗 `over 0%`，2 个含起步峰值滑动窗 `over 1%`）；`js` p50/p95 ≤ `0.29 / 0.32 ms`，`core` p50/p95 ≤ `0.59 / 1.53 ms`。
  - 场景 2（`stream_panel`，42 个 1 秒 `nsh::fps` 窗口 @ `75 Hz`，20 Hz 流式输出 + 2 轮 `FloatPanel` 展开/缩放/切换追问与文件/收起）：`fps/hz` `21–64 / 75`（最高 64/75 = 85%，75 Hz 下未证明持续满帧），`frame` 均值 `1.98–4.76 ms`、p50 `2.20–4.50 ms`、**p95 `3.33–8.25 ms`（全部 42 窗 ≤ `8.33 ms`）**、max `15.69 ms`（31/42 窗 `over 0%`，11 个滑动窗记 `over 1%`）；`js` p50/p95 ≤ `0.42 / 0.60 ms`，`core` p50/p95 ≤ `7.67 / 11.65 ms`。
  - 说明：`frame p95 ≤ 8.33 ms` 仅度量帧渲染耗时，不等同于 120 Hz 实际呈现；浮层在 75 Hz 下亦未证明满帧，120 FPS 需在 ≥ 120 Hz 实体屏以发布包复验。
  - reviewer 第 3 轮遗留（T46 标 `[!]`）：（1）`t46_perf_omarchy.fixture.tsx:104–116` 在结束 rAF 计时后先执行 `scrollToEnd` 再测终点索引，未先量回程终点再跳底；（2）`t46_perf_omarchy.test.tsx:49–63、69–85` 用操作后 10 s `waitUntil` 判定流式增量，未在滚动与浮层开合边界冻结已追加序号以排除结束后补齐。
  - T139 复审：两处已修。fixture 先量回程终点再跳底；滚动起止时冻结已追加的序号，浮层每轮在开、关两次按下时各记一次序号，直接断言区间增量（滚动 ≥ 30、每轮 ≥ 10），再等 `Flow` 渲染到冻结的终值。2026-12-19 在 Omarchy `1280×800@75` 原生窗口跑两次，均 `1 passed`：第一次 `stream_scroll` 中间窗 `52–57 / 75`、`stream_panel` p95 最高 `10.05 ms`；第二次 `stream_scroll` 中间窗 `74, 74, 74 / 75`、p95 `3.57–4.10 ms`，`stream_panel` 42 窗 `fps 21–37 / 75`、p95 `3.19–6.15 ms`，与 T46 基线一致。两次相差来自虚拟机运行间波动，第一次的原因未查明。

### 23. 启动到看到 Worker 最新回复 ≤ 2 次点击；ELY-NSH 组件 ≤ 20；无模糊/玻璃/嵌套卡片/多余分割线/副标题/解释性文字 — `[x]`

- ≤ 2 次点击看到 Worker 最新回复（且最新回复位于 Worker 对话流可见区内）：
  - 桌面端三平台真窗口实测：`core/tests/acceptance_t46.rs` `acceptance_23_and_24_desktop_native_target`（驱动 `app/src/.e2e/t46_platform_desktop.test.tsx`，带 `assertIsolatedCore()` 守卫，独立单跑 `EXIT=1`）在 Windows（`--target windows`，18.01 s）、macOS（`--target macos`，236.26 s）、Linux Omarchy（`--target linux`，12.75 s）全部通过：`reviewer` 拥有早期与最新两条不同回复（`earlier check 01`、`latest check 99`），启动后第 1 次点击选 Swarm 会话（`id:session:local:<sid>`），第 2 次点击点开 `reviewer` 行（`id:worker-title:local:<sid>:reviewer`），断言 `id:flow` 渲染出 `stub: latest check 99` 且其布局框位于 `id:flow` 可见区内（未裁切）。
  - 手机端竖屏与横屏真实 `App.tsx` + `mobileWorkerFlow` 实测：`core/tests/acceptance_t46.rs` `acceptance_23_mobile_two_taps_to_worker_latest_reply`（驱动 `app/src/.e2e/t46_mobile_worker_2taps.test.tsx`，独立单跑 `EXIT=1`）在 Windows（11.53 s）、macOS（133.08 s）、Linux Omarchy（195.45 s）三平台全部通过。测试通过进程内回环 Hub 代理连接真实隔离 `ChildCore`（`reviewer` 连续跑完 5 轮，含早期 `earlier review 01..04` 与最新 `latest review 99`），直接启动真实 `App.tsx` 分别测竖屏（`390×844` Android）与横屏（`812×375` iOS，安全区左右 44、底 21）：两方向均无中间抽屉操作，直接第 1 次点会话行、第 2 次点 `id:worker-jump:reviewer`，断言 `id:mobile-worker >> id:flow` 可见区内直接呈现最新回复 `stub: latest review 99`（未裁切）。配套修复 `app/src/mobile/MobileShell.tsx:633` 仅在键盘弹出且紧凑高度时隐藏 `WorkerStrip`（`app/src/mobile/MobileShell.test.tsx` 亦通过）。
- 组件数 ≤ 20 与隔离导入：
  - `app/src/ui/acceptance23.test.tsx`（`nsh test .` 304/304 通过）断言 `app/src/ui/kit.ts` 精确导出 **10** 个组件（7 个来自 `ely/ui`：`Button`、`CodeBlock`、`Dialog`、`Icon`、`IconButton`、`Spinner`、`StatusDot`；3 个来自 `nsh`/`nsh/base`：`List`、`Input`、`TextView`）。（设计变更说明：T56–T58 重做中开关、勾选胶囊、分段控件、输入行与下拉收口为 `app/src/settings/controls.tsx` 与 `app/src/composer/Picker.tsx` 应用层自绘原件，组件数合规但偏离 PRD「UI 只用 ELY-NSH 组件库」的字面口径。）
  - 静态扫描 `app/src/` 确认除 `kit.ts` 外无任何直接导入 `ely/ui` 组件（仅 3 处 `import type { IconGlyph }` 与 `app/src/settings/prefs.ts` 1 处主题表 `Themes`）。
- 视觉与文案规范核查（需用户看实拍最终确认）：
  - 全量静态扫描手写 `app/src/**/*.{ts,tsx}` 确认 `backdropFilter`、`backdrop-blur`、`linear-gradient`、`radial-gradient`、`boxShadow`、`shadowColor/Opacity/Radius/Offset`、`blurRadius`、`glassEffect`、`glassTintColor`、`shadow-` 全部为 **0 命中**。
  - 无嵌套卡片、无多余分割线与无副标题/解释性文字基于代码审阅与 `app/locales/app.yml`（全部由 `writer` 提供）自查，最终观感需由用户验收实际渲染画面确认。（注：320×568 极窄屏弹键盘压缩等边缘限制见 `TASKS.md` T50d / T58 `[!]` 说明。）

### 24. Core 在 Linux、macOS、Windows 各通过第 5 条；前端 5 平台各通过第 2 条，手机经两种方式之一连接 — `[x]`

- Core 三平台（均使用 `huacnlee/cargo 0.103.0-2`）：
  - Release 编译通过：Windows（`core/target/release/ely.exe`，15.3 MB）、macOS（`core/target/release/ely`，17 MB）、Linux Omarchy（`core/target/release/ely`）。
  - 验收 5（`core/tests/acceptance.rs` `acceptance_5_goal_and_swarm_builtin_workflow_five_tasks_with_commits`）已在 Windows、macOS、Linux Omarchy 三平台全部通过（见第 5 条记录，`core/src/` 自 `8ff828a` 未改动）。
- 前端五平台打包（`nsh package`，五平台均以最终代码重新打包为 `293.0 KB js, 402.5 KB bytecode`，含 `\0` → `\u001f` 修复以通过 `nsh package` CString 校验）与真原生目标验收 2 实测（`core/tests/acceptance_t46.rs`，三平台 `cargo clippy --test acceptance_t46 -- -D warnings` 0 告警；`t46_platform_desktop.test.tsx`、`t46_platform_mobile.test.tsx` 与 `t46_mobile_worker_2taps.test.tsx` 独立单跑均被守卫拒绝 `EXIT=1`；手机端为 Android 模拟器与 iOS 模拟器，非实体手机）：
  1. **Windows**：`nsh package --target windows` → `.nsh\out\Ely`、`.nsh\out\Ely.zip`；`acceptance_23_and_24_desktop_native_target`（`--target windows` 真窗口）通过（18.01 s），Core 核验 1 轮、无 Worker、状态 `waiting`、精确 4 条主线程事件。
  2. **macOS**：`nsh package --target macos` → `.nsh/out/Ely.app`；`acceptance_23_and_24_desktop_native_target`（`--target macos` 真窗口）通过（236.26 s），Core 核验 1 轮、无 Worker、状态 `waiting`、精确 4 条主线程事件。
  3. **Linux（Omarchy）**：`nsh package --target linux` → `.nsh/out/Ely`、`.nsh/out/Ely.tar.gz`；`acceptance_23_and_24_desktop_native_target`（`--target linux` Wayland 真窗口）通过（12.75 s），Core 核验 1 轮、无 Worker、状态 `waiting`、精确 4 条主线程事件。
  4. **Android**：`nsh package --target android` → `.nsh\out\Ely.apk`（`arm64-v8a`、`armeabi-v7a`）；`acceptance_24_mobile_native_target_via_cloudflare`（`--target android --device emulator-5554`，真 Android 15 模拟器经真实 Cloudflare Wrangler Hub 配对连接；统一读取 `ANDROID_ADB_SERVER_PORT` 默认 `5039` 与 `ELY_ANDROID_DEVICE` 默认 `emulator-5554` 同步传给 `adb` 与 `nsh`，并改用 `adb reverse --no-rebind` 冲突自动换端口、退出仅清理本次绑定，实测运行前后 `adb reverse --list` 均为空）通过（19.66 s），Core 核验 1 轮、无 Worker、状态 `waiting`、精确 4 条主线程事件。
  5. **iOS**：`nsh package --target ios` → `.nsh/out/Ely.app`（链接实编 `prebuilt/ios/libtailscale.a`）；`acceptance_24_mobile_native_target_via_cloudflare`（`--target ios`，真 `iPhone 18 Pro Max` 模拟器经真实 Cloudflare Wrangler Hub 配对连接）通过（154.95 s），Core 核验 1 轮、无 Worker、状态 `waiting`、精确 4 条主线程事件。
- 实机联调修复：针对真实 iOS/Android 模拟器暴露的软键盘吞首次点击问题，为 `MobileOnboarding.tsx`、`Settings.tsx`、`SessionTree.tsx`、`WorkerStrip.tsx`、`Picker.tsx`、`FolderPicker.tsx` 的可交互 `Scroll`/`List` 补加 `keyboardShouldPersistTaps="handled"`，并在双移动模拟器实测一次点击即可提交与选择。

## 本轮改进（25–43）

日期：2026-12-16。基线提交：`c5d1ff7`（T65–T92）。状态与各条 `TASKS.md` 标记一致：`[!]` 表示 reviewer 第 3 轮未过，未解决问题写在 `TASKS.md` 对应条目下，这里只列证据与编号。
2026-12-19（T139b）：25–43 下列出的未解决问题都已修并经 reviewer 复审，各条由 `[!]` 改 `[x]`；逐条去向见第 59 条的再审表。
全量测试（2026-12-16，Windows）：core `cargo test --no-fail-fast` 201 通过、0 失败、10 忽略（PATH 前置 `.tmp/nsh09/bin`，本机 PATH 上的 nsh 已是 0.10.0，与 `nsh.json` 的 `>=0.9, <0.10` 不符）；app `nsh test` 逐文件（`app/src` 下除 `.e2e/` 外 50 个测试文件，逐个记退出码与「N test(s):」计数）427 通过、0 失败、50 个退出码均为 0，`nsh check` 通过；`app/ext/ely-app` `cargo test` 4 通过，`app/ext/ely-tailscale` `cargo test` 13 通过；tailnet `go test ./...` 通过；hub `npm run check` 通过、`npm test` 5/5。

Windows 真窗口实拍（2026-12-16，`nsh test --target windows`，临时测试打开各组件的测试夹具后截图，截图存 `.tmp/t93/shots/`，不入库）：工作组收起与展开（标题「Worked for 8s · Edited 1 file · Ran 1 command · Read 1 file · 1 thought · 1 failed」、失败标记、回答在组外、运行中的 `cargo test` 行）、审批卡替换输入卡（1/4、Allow/Always allow/Reject、Stop）、排队卡片（3 条，上下移、编辑、删除、停止并发送）、侧栏「需要处理」区（Approval、Plan ready、未读点、`PR #12`、归档区）、停靠面板四标签与本轮 diff、命令面板（快捷键标签）、首次启动引导（Ready/Needs sign-in/Disabled/Unusable）、版本卡片（新版本与下载）。截图是静态夹具画面，不验证动效。实拍发现：未读会话行加粗的中文标题在 Windows 上逐字粗细不一（部分字形回退到常规字重），已改为未读只用圆点、标题不加粗（见第 32 条）；引导卡「Needs sign-in」的方点颜色很暗。真窗口逐帧（2026-12-16，`--target windows`，`clock.pause()` 后每 `runFor` 一步截图，存 `.tmp/t93/frames/`，不入库）：停靠面板打开（`DesktopLayout.fixture.tsx`），0 ms 不可见，16 ms 起淡入（下划线红通道 54→255，160 ms 到满），下划线左缘从 868.0 pt 单向移到 861.3 pt（6.7 pt），96 ms 停住，无过冲、无飞行；设置换页（`Settings.fixture.tsx` 的真实 `Settings`，外观页按到语言页），新页 0 ms 不可见，16 ms 起淡入（页面区亮度均值 17→41.6，112 ms 到满），页顶从 131.3 pt 单向移到 123.3 pt（8 pt），128 ms 停住；运行中工具行的文字亮度 0–1000 ms 往返（列均值 45→74→68），图标与位置不动。手机两级导航与抽屉不能在 `--target windows` 上以手机平台运行，没有逐帧记录，只有无头测试。

### 25. 思考、计划、用量、斜杠命令、非文本内容进入线程与会话信息（T67）— `[x]`

- `core/tests/session.rs` `thoughts_plans_media_usage_and_commands_reach_the_thread_and_session_and_reset_with_a_new_agent`（`--rich` 测试桩：思考、两步计划、上下文用量、图片链接、`review` 命令）；`app/src/flow/Flow.test.tsx`「a turn shows its latest plan…」。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T67（换 agent 清空命令与用量后的推送，审后已修未复审）。

### 26. 能力表门控控件（T68）— `[x]`

- `core/src/agents_cache/tests.rs` 单测 `caps_keep_the_newest_handshake_apart_from_the_model_catalog`、`core/tests/check.rs` 2/2；`app/src/composer/Extras.test.tsx`「an agent without images offers no attach key…」、`app/src/composer/Approval.test.tsx`「an agent whose caps list no plan mode is not offered Plan」。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T68。

### 27. 权限模式与审批卡（T69、T82）— `[x]`

- `core/tests/session_permit.rs` 5/5（批准、拒绝、停止取消、重启记拒绝；直接调 `Sessions`，未模拟前端断线）；`app/src/composer/Approval.test.tsx` 9/9。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T69（ACP 回复失败未回传会话层）、T82。

### 28. 图片与文件附件、`@` 文件、`/` 命令、上下文用量环（T70、T84）— `[x]`

- `core/tests/session_attach.rs` 4/4；`app/src/composer/Extras.test.tsx` 15/15。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T70、T84（小窗口与横屏键盘下的可用高度）。

### 29. 应用内登录（T71）— `[x]`

- `core/tests/agents_login.rs`；`app/src/settings/AgentsPage.test.tsx`。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T71。

### 30. 每轮检查点、本轮改动、从这里回退（T72、T80、T81）— `[x]`

- `core/tests/session_rewind.rs` 2/2；`app/src/flow/Flow.test.tsx`（本轮改动卡、回退与撤销、无检查点时不提供回退）。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T72、T80、T81。

### 31. 可见消息队列（T73、T83）— `[x]`

- `core/tests/session_queue.rs` 4/4；`app/src/composer/Queue.test.tsx` 8/8。
- T73 `[x]`；原未解决（T139b 复审通过，已修）：`TASKS.md` T83（手机横屏键盘下按钮被遮）。

### 32. 生命周期与「需要处理」区（T74、T86）— `[x]`

- `core/tests/session_life.rs` 6/6；`app/src/tree/SessionTree.test.tsx`、`app/src/tree/model.test.ts`。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T74、T86。实拍发现未读行加粗的中文标题在 Windows 上逐字粗细不一（字形回退）；T93 改为未读只用圆点，标题只在选中时加粗。

### 33. 标题生成（T75）— `[x]`

- `core/tests/session_life.rs` `the_first_turn_names_the_session_unless_renamed_or_unforkable`。

### 34. Goal 轮数与 token 上限（T76）— `[x]`

- `core/tests/session_goal.rs` 8/8；`app/src/composer/Session.test.tsx`「the Goal menu sets a turn limit and a token budget…」。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T76。

### 35. 动效：无飞行与形变，运行态动画（T77）— `[x]`

- `app/src/ui/motion.ts` token；`app/src/mobile/MobileShell.test.tsx`、`app/src/panel/BottomDrawer.test.tsx`、`app/src/flow/Flow.test.tsx`（运行中微光）；停靠面板、设置换页与运行态的真窗口逐帧结果见上文；手机两级导航与抽屉没有逐帧记录。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T77（抽屉淡出期间点按穿透、手机两级导航叠影、`SessionView.test.tsx` 按旧时长断言；同条所列 `FloatPanel.test.tsx` 已随 T85 删除）。

### 36. 工作组折叠与按类型渲染（T78、T79）— `[x]`

- 2026-12-23 起工作组已按用户要求去掉（T204、第 102 条），按类型渲染不变；下面是当时的记录。

- `app/src/flow/Flow.test.tsx` 31/31（工作组、命令输出与退出码、真 diff、搜索结果）；`app/src/flow/model.test.ts` 17/17。
- 大文件实测（2026-12-16，无头）：新建 1 万行文件的 diff 展开用 0.7 s，10 万行用 3.8 s；T93 加 `DIFF_LINES = 5000`，两侧合计超过 5000 行时改显截断的纯文本（`model.test.ts` 覆盖 5001 行与 5000 行，加断言后单独重跑 17/17 通过；427 条全量结果早于这两条断言）。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T78、T79（T79③ 由上条处理，未经复审）。

### 37. 停靠标签面板（T85）— `[x]`

- `app/src/panel/Dock.test.tsx` 7/7、`app/src/panel/BottomDrawer.test.tsx` 6/6、`app/src/net/core.test.tsx` 35/35。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T85（第 3 轮 2 项审后已修未复审）。

### 38. 提交与 PR（T87）— `[x]`

- `app/src/panel/GitBar.test.tsx` 6/6；`core/src/git.rs` 单测 `commit_and_push_stay_in_the_session_folder_and_its_branch`；`core/tests/session_life.rs` 的 PR 记录、写操作与轮次互斥两测。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T87（5 项）。

### 39. 桌面通知（T88）— `[x]`

- `app/src/net/notify.test.ts` 11/11；`app/src/settings/Settings.test.tsx`（开关）。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T88（审后已修未复审）。

### 40. 命令面板与快捷键（T89）— `[x]`

- `app/src/commands/Palette.test.tsx` 4/4、`app/src/commands/shortcuts.test.ts` 3/3、`app/src/App.test.tsx`。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T89（丢弃坏条目后默认键与保留条目同键）。

### 41. 桌面首次启动引导（T90）— `[x]`

- `app/src/session/Onboarding.test.tsx` 2/2、`app/src/net/catalog.test.ts` 8/8。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T90（终端登录后不重新探测、唯一机器断线后缓存未清、登录与列表无共同序号）。

### 42. 应用图标（T91）— `[x]`

- `app/scripts/gen-icon.py` 生成桌面、iOS（RGB 无透明 1024）、Android 前景与单色层；`nsh check` 接受按平台的 `icon`；托盘三态模板 SVG，`app/src/tray/icon.test.ts` 2/2。打包产物中的图标在 T94 发布时核对。

### 43. 更新检查（T92）— `[x]`

- `core/src/update.rs` 单测 3/3；`app/src/settings/UpdateCard.test.tsx` 4/4；2026-12-16 实测 GitHub 接口返回 `v0.1.0` 与发布页地址。
- 原未解决（T139b 复审通过，已修）：`TASKS.md` T92（第 3 轮测试缺口审后已补，未复审）。

### 发布前核对（T93）

- 升级：`v0.1.0` 源码另编 `ely` 与 `ely-stub`，在 `.tmp` 下的独立主目录（`USERPROFILE`）用 0.1.0 Core 添加 agent、建会话、答完一轮；换当前 Core 打开同一目录：会话列表、线程 4 条事件照常读出，再发一条消息经 `session/load` 续接（回答带上一轮内容），日志只有自检与脚本请求格式的告警。0.1.1 前端连 0.1.0 远程 Core 时新请求会被拒，发布说明写明各机器一起升级。
- 构建机：`release.yml` 只有 macOS、Windows、Linux 三个任务，跑在组织级自托管 runner（`mac-signing`、`elysia-windows`、`omarchy-amd64`，2026-12-16 均在线）；`elysia-windows` 不是本机。`v0.1.0` 的 Android `.apk` 不来自流水线。
- 未做：Mac 与 Omarchy 上的测试和 runner 上的 nsh 版本核对（本会话没有 `ELY_REMOTE_*` 环境变量，连不上）；打包应用的真实 agent 冒烟。
- 不在本轮：客户端文件读写与终端能力、建会话时传 MCP 服务器（A50）；限额识别与到点恢复；真正的中途插话与对话回退（A51 只做停止并发送、只回退文件）；`ely check` 命令行输出没有改成能力表（能力表经 `agents.list` 的 `caps` 下发）；首次启动引导只显示登录状态，登录在设置的 agent 页。

## 0.1.3（44–60）

日期：2026-12-19。状态：`[x]` 在所述测试场景下通过，`[!]` 不等于通过，`[ ]` 未做。各条的端到端流程跑在 `ely-stub` 测试桩上，真实 agent 只用于目录与自检。
复跑（T140，最后一次代码修改之后）：
- Windows 本机：Core 41 组 453 通过、0 失败（11 忽略）；clippy `-D warnings` 通过；app `nsh check` 通过，`nsh test .` 756/756；`nsh package --target windows`（含更新 zip）与 `--target android` 成功。
- Mac：Core 42 组 479 通过、0 失败（12 忽略）；clippy 通过；`nsh test .` 756/756；ely-app 与 tailnet 测试通过；`nsh package --target macos`（含更新 tar.gz）与 `--target ios` 成功（未签名，签名在发布流水线）。
- Omarchy：Core 42 组 484 通过、0 失败；clippy 通过；`nsh test .` 756/756；ely-app 8/8、tailnet 通过；`nsh package --target linux` 成功。
- `python -B scripts/invariants.py`：653 个 bug、89 条不变量，0 错误。
- I71：`core/tests/packaging.rs` Windows 5/5、Mac 6/6、Omarchy 7/7（按平台启用）；变异（stop.nsh 去掉目录前缀的分隔符、package.sh 改 `trap … ERR`、忽略钥匙串还原失败）各被抓到。

### 44. 一次性自动化到点开会话，前端关闭时同样运行 — `[x]`

- `core/tests/protocol/automations.rs` `t112_due_automations_run_once_wait_for_a_busy_folder_and_record_failures`（Core 内调度，无前端连接时到期即开会话，`Meta.automation` 记自动化 id，一次性开成即关）；`app/src/automations/Automations.test.tsx`「the automations row sits under New session, marks unread and running runs, and runs stay out of the folder groups」「an open automation lists its runs with title, state and unread dot; one opens its session (T130)」。

### 45. 主 agent 建每天 09:00 的自动化，能列出与删除 — `[x]`

- `core/tests/protocol/mcp.rs` `t113_ely_mcp_manages_the_folder_automations_and_loads_skills`（`ely mcp` 的 `automation_create`/`automation_list`/`automation_delete` 经 `/api/automations`，沿用会话的文件夹、agent、模型与权限）；`core/tests/session_mcp.rs` `t109_t113_main_sessions_get_ely_mcp_and_the_enabled_servers_the_agent_takes_and_workers_and_forks_get_none`；`Automations.test.tsx`「each automation is one row: agent and error marks, …」。主 agent 为测试桩，真实 agent 调工具未测。

### 46. 文件夹忙时等待；错过 3 次只补 1 次；占用时写明自动化并给链接 — `[x]`

- `t112_due_automations_run_once_wait_for_a_busy_folder_and_record_failures`；`core/src/automations` `t112_a_recorded_run_merges_earlier_due_runs_turns_a_one_time_rule_off_and_keeps_its_failure`；`core/src/automations/props.rs` `t111_every_runs_on_its_grid_once_after_the_last_run`；`Automations.test.tsx`「a folder held by an automation's run names it in the input card with a link that opens the run (A84, T129)」。

### 47. 规则的下次运行时刻（属性测试）— `[x]`

- `core/src/automations/props.rs`：`t111_daily_runs_at_its_local_time_on_its_days_and_nothing_in_between`、`t111_every_runs_on_its_grid_once_after_the_last_run`、`t111_once_is_due_at_its_local_time_until_it_runs`、`t111_a_skipped_time_runs_an_hour_later_and_a_repeated_time_runs_once`（夏令时跳过的 02:30 记为 03:30，重复的只取第一次）、`t159_a_daily_rules_later_runs_are_each_next_after_the_one_before_within_a_week`。

### 48. MCP 页 stdio 服务器、工具数、停用、缺变量 — `[x]`

- `core/tests/mcp.rs` `a_stdio_server_lists_every_page_of_tools_with_its_variables_filled_in`（另有 http、sse 两条）；`core/src/mcp/tests.rs` `variables_expand_and_missing_ones_are_named_once_in_order`；`core/tests/session_mcp.rs`（启用的服务器交给主会话、停用的不交）；`app/src/settings/McpPage.test.tsx`「rows show the name, the command or address, missing variables and the switch (T131)」。agent 调用工具用测试桩记录收到的 `mcpServers`，真实 agent 调用未测。

### 49. 技能出现在技能页与 `/` 菜单，停用后不再列出 — `[x]`

- `core/src/skills.rs` `t110_listing_reads_both_places_and_a_usable_folder_skill_wins_a_shared_name` 等；`core/tests/session_attach.rs` `t110_a_skill_reaches_the_agent_as_one_text_block_and_the_thread_keeps_its_name`；`app/src/settings/SkillsPage.test.tsx`「skills group by source, …」；`app/src/composer/Extras.test.tsx`「the / menu shows each command's argument hint, then the enabled skills under Skills; …」。

### 50. 20,000 个文件里 `@` 找得到；句中触发；文件夹只写文字 — `[x]`

- `core/src/files/tests.rs` `find_does_not_slow_down_faster_than_the_files_grow`（原来断言 2 万个文件 2 秒内，忙时偶发失败，T213 改成比两种规模的用时）；`app/src/composer/Extras.test.tsx`「an @ word lists the session's files, …」「a folder is offered too, and picking it writes @folder/ as text only …」；`app/src/composer/state.props.test.ts`「I79 reference property: …」；`app/src/ui/design.props.test.tsx`「T136: on a real window the @ menu opens for the word the caret sits in mid-sentence, …」（Linux 真窗口见 58）。

### 51. 新会话 `/` 列出最近会话的命令与技能；Core 重启后仍在 — `[x]`

- `app/src/composer/suggest.props.test.ts`「I80 recent property: …」；`core/tests/session.rs` `commands_outlive_a_core_restart`；`Extras.test.tsx`「the / menu shows each command's argument hint, …」。

### 52. 发送键 — `[x]`

- `app/src/composer/Queue.test.tsx`「the send key (A77): with Return set, Return sends and Shift+Return breaks the line; with Ctrl+Return set, …」及同文件 Ctrl+Return 排队编辑两条；设置存 `settings.sendKey`。

### 53. 草稿 — `[x]`

- `Queue.test.tsx`「drafts (A78): …」「new-session drafts (A78): …」；`app/src/composer/state.props.test.ts`「I82 draft property: …」。

### 54. 额度限制等待 — `[x]`

- `core/tests/session_goal.rs` `t114_goal_waits_out_a_usage_limit_across_a_restart_and_retries_behind_the_note`（不计入重试，按重置时刻等待，`Meta.retry_at`，重启后接着等，排队消息不发出）；`core/src/acp/event` 的 `i78_usage_limits_and_their_resets_are_read_exactly`。

### 55. 累计花费 — `[x]`

- `app/src/composer/Extras.test.tsx`「the context ring's hint adds the session cost the agent reports」。

### 56. 不变量与属性测试 — `[x]`

- `python -B scripts/invariants.py`：653 个修过的 bug、89 条不变量，0 错误；每条 bug 归到一条不变量，每条不变量都有测试。结论：反例已修 23、已证明 3、未证明 63（未证明的写明原因）。I71 由 T140 补 `core/tests/packaging.rs`。

### 57. 自动化保留最近 20 次运行 — `[x]`

- `core/tests/session_automation.rs` `t112_a_run_ends_its_agent_after_its_turn_and_only_the_newest_20_runs_stay`（第 21 次结束后删第 1 次连同检查点，置顶的保留；运行一轮结束结束其 agent 进程）。

### 58. 新界面的 fixture 测试：无头与三平台真窗口 — `[!]`

- `app/src/ui/design.props.test.tsx`。无头 10/10；`--target windows` 10/10；`--target macos` 10/10；`--target android`（模拟器 emulator-5554）10/10；`--target ios`（模拟器）8/10，自动化编辑器三个框在 30 秒内没输完、句中 `@` 失败；验收 58 不列 iOS，但 T141 会把 iOS 构建传到 TestFlight，设计测试未全过。
- 未通过：`--target linux` 2/10。Omarchy（Hyprland，`hyprctl eval` 加全部浮动规则）上改尺寸不生效，窗口停在 1000×700，7 个尺寸场景在第一次改尺寸即失败。原因未能归到产品或驱动（I69 结论，T136「信息不足」）。Linux 真窗口上的改尺寸、滚动与句中 `@` 未经验证。
- T136 第 2 轮时 Linux 8/10 是假通过（窗口没改尺寸、滚动没动，测试没有回读）；第 3 轮起测试回读实际尺寸并明确失败，此后为 2/10，不是回归。
- 句中 `@`（光标移到句中再打 `@`）只在 Windows、macOS 真窗口与 Android 模拟器上验证过；Linux 与 iOS 模拟器上失败，原因同样未归到产品或驱动。
- T140 修的测试问题：真窗口按墙钟跑，一轮核对超过 1 分钟时「In 2m」等文字中途变化，Windows 上报假重叠与「两轮时钟都变」。改为测试给应用手动时钟（`open` 的 `clock: {}`），只随测试的等待走；中途变了的时钟文字不判重叠、整轮重跑，至多 3 轮。

### 59. 0.1.2 的 74 个 [!] 条目再审表 — `[x]`

- 结论：已修 64、作废 3、仍未解决 7（均为环境或实拍）。依据：T139a、T139b 各批结论（全文见提交 9a595aa 的 TASKS.md）。

| 条目 | 结论 | 去向或原因 |
| --- | --- | --- |
| T01 | 已修 | T116、T117 |
| T02 | 仍未解决 | 环境：pi、omp、devin、grok、droid、kimi 在三台机器都没有账号或 API key |
| T04 | 已修 | T116、T117 |
| T05 | 已修 | T116、T117 |
| T06 | 已修 | T116、T117 |
| T07 | 仍未解决 | 环境：测试机没有 ≥ 120 Hz 的实体屏；脚本问题已在 T139 修 |
| T08 | 仍未解决 | 环境：要已登录 Workers Free 账号的浏览器点一次部署按钮 |
| T09 | 仍未解决 | 环境：没有 Tailscale 账号，官方控制面未测（Headscale 下已过） |
| T10 | 已修 | T16、T55、T116、T117 |
| T11 | 已修 | T16、T55、T116、T117 |
| T12 | 已修 | T16、T55、T116、T117 |
| T13 | 已修 | T16、T55、T116、T117 |
| T15 | 已修 | T16、T55、T116、T117 |
| T16 | 已修 | T16、T55、T116、T117 |
| T17 | 已修 | T117；Found 不含文件戳为已记限制 |
| T18 | 已修 | T16、T55、T116、T117 |
| T19 | 已修 | T55、T114、T119、T120、T139a |
| T20 | 已修 | T117、T139b（B649）；长命令起点按整秒比较为已记限制（V45） |
| T21 | 已修 | T55、T114、T119、T120、T139a |
| T22 | 已修 | T55、T114、T119、T120、T139a |
| T23 | 已修 | T133 |
| T24 | 作废 | 演示页 `app/src/demo/Motion.tsx` 随 T77 删除 |
| T25 | 已修 | T133 |
| T26 | 已修 | T117、T27 |
| T27 | 已修 | T133、T139b（B650） |
| T28 | 已修 | T133、T139a |
| T29 | 已修 | T133、T139a |
| T30 | 作废 | `FloatPanel` 随 T85 删除 |
| T31 | 已修 | T133、T139a |
| T32 | 已修 | T133、T139a |
| T33 | 已修 | T124、T139a |
| T34 | 已修 | T135 |
| T35 | 已修 | T120、T124 |
| T36 | 已修 | T138 |
| T38 | 已修 | T138 |
| T39 | 仍未解决 | 环境：没有 Tailscale 账号，官方控制面与应用内交互登录未测；代码遗留已在 T138 修 |
| T40 | 已修 | T124、T138 |
| T41 | 已修 | T138、T139a |
| T46 | 仍未解决 | 环境：Omarchy 虚拟机最高 74.99 Hz，没有 ≥ 120 Hz 实体屏；测试假阳性已在 T139 修 |
| T50d | 作废 | 浮层被停靠面板取代，输入区预算由 V85（T124）给出 |
| T51 | 已修 | T56 |
| T54 | 已修 | T55、T117 |
| T55 | 已修 | T55、T117 |
| T58 | 已修 | T46、T124 |
| T59 | 已修 | T117 |
| T60a | 已修 | T117 |
| T60c | 已修 | T120 |
| T63a | 已修 | T124 |
| T64 | 仍未解决 | 未做：手机与 macOS/Linux 真窗口实拍；真实 agent 中途换模型只测了 codex |
| T67 | 已修 | T118 |
| T68 | 已修 | T118 |
| T69 | 已修 | T118 |
| T70 | 已修 | T118 |
| T71 | 已修 | T118 |
| T72 | 已修 | T118、T139b（B651–B653） |
| T74 | 已修 | T120 |
| T76 | 已修 | T120 |
| T77 | 已修 | T124 |
| T78 | 已修 | T134 |
| T79 | 已修 | T134 |
| T80 | 已修 | T134 |
| T81 | 已修 | T134 |
| T82 | 已修 | T134 |
| T83 | 已修 | T124 |
| T84 | 已修 | T124 |
| T85 | 已修 | T134 |
| T86 | 已修 | T134 |
| T87 | 已修 | T118（gh 部分无测试，测试机不装 gh） |
| T88 | 已修 | T135 |
| T89 | 已修 | T123、T135 |
| T90 | 已修 | T135 |
| T92 | 已修 | T135 |
| T96 | 已修 | T135 |
| T97 | 已修 | T135 |

### 60. 发布 0.1.3 — `[x]`

- 用户 2026-12-19 确认发布，并接受 Linux 真窗口未经验证、iOS 构建上 TestFlight。
- 流水线 50554501308（tag `v0.1.3`，提交 `5be32fd`）：ios、windows、macos、linux、manifest 全部成功；本机 Android 包上传后重跑 manifest 成功。
- `latest.json`：版本 0.1.3，含 `windows-x86_64`（`Ely-0.1.3-windows-x86_64.zip`）、`macos-aarch64`（`Ely-0.1.3-macos-aarch64.tar.gz`）与 `android`（`Ely-0.1.3-android.apk`），三个链接均返回 200；带 `latest.json.sig`。
- 发布页附件：`.dmg`、Windows `.exe` 与 `.zip`、macOS `.tar.gz`、Linux `.AppImage` 与 `ely_0.1.3_amd64.deb`、Android `.apk`；`releases/latest` 指向 `v0.1.3`；发布页正文（中英双语，Changes、Upgrade Notes、Known Issues、Packages）由 writer 另写（报告 ud1omt70ho9pei7b3zmx8a0a），原样写入；`packaging/notes/` 的一句摘要是应用内更新卡片用的说明，也由 writer 写。
- TestFlight：ios 任务上传 0.1.3 build 1，App Store Connect 处理结果 VALID。
- Android：`versionName` 0.1.3，签名证书 SHA-256 `a0dd3e56…64ba` 与 0.1.2 相同；`versionCode` 仍为 1（与 0.1.2 相同，覆盖安装可用，未改）。

## 0.1.4（61–75）

日期：2026-12-21。状态：`[x]` 在所述测试场景下通过，`[!]` 不等于通过，`[ ]` 未做。端到端流程跑在 `ely-stub` 测试桩上；真实 agent 用于第 67 条，真实 Cloudflare 用于第 70 条。
复跑（T171，最后一次产品代码修改之后）：
- 全量复跑在提交 `827ff6d`（NSH 0.10.1、组件库 0.3.4，最后一次产品代码修改），三台机器都先用 `packaging/nsh.sh` 装 0.10.1。其后 `bd2b028`、`743732c` 只改测试，各自只专项复跑所改的测试。
- Windows 本机：Core 44 组 490 通过、0 失败（11 忽略）；clippy、`nsh check` 通过；`nsh test .` 808/808；ely-app 与 tailnet 测试通过。
- Mac：Core 44 组 509 通过、1 失败（12 忽略）：`permit_props.rs` I40 竞态检查覆盖数不足（每例不变量都成立），`743732c` 把折半下限由 25 µs 改为 5 µs 后 Mac 单跑 5/5、Omarchy 3/3、Windows 3/3（B659）；clippy、`nsh check` 通过；`nsh test .` 808/808；ely-app 与 tailnet 测试通过。
- Omarchy：Core 44 组 515 通过、1 失败（12 忽略）：`acceptance_t45.rs` 第 21 条读盘早于该轮收尾事件，`bd2b028` 改为先等会话回到 `waiting`，改后单跑 3/3；clippy、`nsh check` 通过；`nsh test .` 808/808；ely-app 与 tailnet 测试通过。
- 真窗口与模拟器（`design.props.test.tsx`，11 条）：见第 72 条。

### 61. 远程连接调用受限请求回 forbidden；远程提示词的一轮不能建、删自动化 — `[x]`

- `core/tests/remote_tier.rs` `a_remote_device_cannot_change_this_machines_ely_settings`：经测试 hub 的上行隧道调用 `agents.update`、`agents.login`、`workflows.save`、`workflows.delete`、`mcp.save`、`mcp.check`、`automations.save`、`automations.delete`、`link.get`、`link.set`、`link.deploy`、`link.deploy.cancel`，每个都回 forbidden；本机回环对其中 9 个不回 forbidden（`link.set`、`agents.login`、`link.deploy` 不在该循环：`link.set` 在同一测试单独调用成功，`agents.login` 的本机调用在 `core/tests/agents_login.rs`，`link.deploy` 的本机调用未在本测试验证）。远程发的一轮之后，`/api/automations` 的 create 与 delete 都回 remote device 错误；本机发一轮之后，create 与 delete 都成功（T171 补 delete；删掉 `schedule.rs` 删除分支的 `remote_prompted` 时测试失败）。
- 手机端不显示受限控件：`app/src/settings/Restricted.test.tsx`（4 条，按遍手机上每个可按控件，核对没有受限调用）。

### 62. 仓库配置的 fsmonitor、本地 filter 与 textconv 不被执行；全局 filter 照常 — `[x]`

- `core/src/files/tests.rs` `a_repository_fsmonitor_hook_never_runs`、`a_repository_filter_and_textconv_never_run_but_a_global_filter_does`（文件树、diff、git 区读状态与检查点所用的 `add -A` 环境；没有跑完整的检查点与回退流程）。

### 63. 回退保留只是不再被忽略的文件；回退的并发与崩溃 — `[!]`

- `core/src/checkpoint.rs` `a_rewind_keeps_files_the_turn_only_stopped_ignoring`（删 `.gitignore`）、`a_rewind_keeps_files_a_narrowed_ignore_rule_exposed`（放宽规则）；前者回退后撤销回到回退前，后者回退并重试回退，不撤销。
- `core/tests/rewind_races.rs`：`a_rewind_holds_off_turns_in_a_folder_inside_it`、`an_undo_over_an_edited_file_the_rewind_kept_as_ignored_is_refused`、`an_undo_point_left_by_a_crash_after_the_save_is_removed_on_the_next_start`、`core/tests/session_rewind.rs` `a_rewind_cut_by_a_crash_is_settled_on_the_next_start`（回退中途中断后重启对账）、`an_undo_reads_links_as_git_stores_them`、`an_undo_sees_an_executable_bit_changed_after_the_rewind`。
- T171b 追加 3 轮：撤销前的比对按原始字节认路径、按需加引号，`NotADirectory` 记为不存在，文件夹与 FIFO 记为存在，跳过子模块（`core/tests/rewind_races.rs` `an_undo_reads_paths_with_newlines_cr_and_quotes_whole`、`an_undo_keeps_names_that_are_not_utf8_apart`、`an_undo_checks_every_kind_of_entry`、`an_undo_over_a_fifo_is_refused`）。
- 未通过（T149 `[!]`）：文件夹被一轮换成同名文件时，回退还原文件夹后立即撤销、其间没有改动，仍被误拒（`Changed(["f"])`）；误拒方向安全，不丢文件。

### 64. 不同名上游推到 `origin/<本地分支名>` — `[x]`

- `core/src/git.rs` `a_push_of_a_branch_tracking_another_name_publishes_it_under_its_own`（`checkout -b feature origin/main` 后推送，远端 `main` 不动，出现 `feature` 并设为上游）；`app/src/panel/GitBar.test.tsx` 推送键旁显示目标分支名（`git-push-target` 为 `origin/feature/login`；推送完成、没有待推送提交后隐藏）。

### 65. 自动化第 21 次运行后，未读、发过消息与置顶的运行保留 — `[x]`

- `core/tests/session_automation.rs` `t112_a_run_ends_its_agent_after_its_turn_and_only_the_newest_20_runs_stay`（置顶、未读、发过消息的各保留一个；已读、未置顶、没发过消息的最早一次被删）。

### 66. MCP 掩码与未知字段 — `[x]`

- `core/src/mcp/tests.rs` `a_masked_value_is_not_sent_to_a_changed_endpoint`（保留掩码时改 url、类型、命令、参数、加 header、加 env 项或加未知字段，保存都被拒；`mcp.check` 只收名字与 revision，检查的是已存的配置，因此被拒的改动到不了检查）、`unknown_fields_survive_a_save_and_sessions_still_open`；`app/src/settings/mcp.props.test.ts`「an unchanged edit gives back the same file, switches, unknown fields and a server named ely included (T131, T152)」。

### 67. 真实 agent 连续 30 分钟不出现 `send failed because receiver is gone` — `[x]`

- 浸泡（2026-12-21，Windows 本机，真实 Claude Code、sonnet，`core/examples/soak_probe.rs` 30 分钟）：352 轮，每轮一次工具调用与其笔记文件；排队 117/117 发出，追问 59 次，工具事件 1760 条，无错误；Core 日志 `.tmp/soak.log` 中 `receiver is gone` 出现 0 次。
- 根因与回归测试（T144）：两轮之间退出的 agent 被复用时出现该错误；`core/tests/session_life.rs` `an_agent_that_exits_between_turns_is_resumed_by_the_next_message`（测试桩 `--exit-after`）与 Worker 一条。本条的浸泡只证明连续使用下不出现，没有复现原故障。

### 68. 技能页按 agent 分标签，各读各自的目录 — `[x]`

- `core/src/skills/tests.rs` `t154_each_agent_reads_its_own_skills_folder_and_turning_off_stays_in_it`；`app/src/settings/SkillsPage.test.tsx` T158 三条（每个已启用 agent 一个标签；停用的标签回到第一个；十个 agent 在窄窗口都能选到）。

### 69. 追问选模型 — `[x]`

- `core/tests/followup.rs` `a_followup_answers_on_the_model_it_picks`（测试桩报告当前模型，主会话不变）；`app/src/panel/FollowupPanel.test.tsx`「T155: the follow-up shows the session's model and level …」。

### 70. 一键部署 Cloudflare — `[!]`

- `app/src/settings/ConnectionDeploy.test.tsx` 6 条（步骤、取消、手机码与到期、失败；离开页面再回来；Core 结束后部署键恢复；经 Tailscale 发起后再打开页面）；`app/src/net/core.sessions.test.tsx`「deploy progress and its result outlive a dropped connection」；`core/src/link/deploy.rs` `settled_retries_only_what_the_edge_can_still_change`。
- 实测（2026-12-21，临时 worker `ely-hub-probe-t170`，用后删除）：`core/examples/deploy_probe.rs` 取消、部署、再部署复用 `HUB_SECRET`、hub 拒绝时换 secret、远端删除 secret 后生成新值、本机配对与第二张码配对都通过。浏览器登录由已登录的 wrangler 跳过，未在未登录状态下点一次部署；手机没有用真机接入。
- T171b 追加 3 轮修掉上次 4 条及其后发现的顺序问题：`core/src/link/deploy.rs` `a_pairing_retry_takes_a_new_code_when_the_hub_used_up_the_last`、`a_pairing_code_expires_counted_from_before_the_hub_issued_it`；`core/src/link/mod.rs` `a_deploy_holds_its_slot_until_its_outcome_is_published`、`a_phone_code_expiry_clears_only_its_own_deploy`；`core/src/server/mod.rs` `a_failed_manual_connect_keeps_the_deploy_and_its_phone_code`；`app/src/net/deploy.test.ts` 3 条；`ConnectionDeploy.test.tsx` 增至 6 条（取消被拒先于、晚于部署结果，断线丢失的取消）。
- 未通过（T170 `[!]`）：手动连接成功后的清除在 op 锁之外，其间另一连接启动并立即失败的部署，失败原因会被清掉。

### 71. 自动化页周视图、倒计时、静音、调度暂停原因 — `[x]`

- `app/src/automations/Automations.test.tsx` 与 `model.test.ts` 的 T159 六条（周视图、每隔 N 分钟一天一块、倒计时、320 pt、Core 给的后续时刻）；`Automations.test.tsx` 与 `app/src/net/notify.test.ts` 的 T168 六条（静音键、静音的运行不发通知、读写失败）；`Automations.test.tsx`「a paused scheduler shows why at the top of its machine's automations …(T153)」；`core/tests/protocol/automations.rs` `t153_an_unrecorded_run_pauses_the_scheduler_until_the_file_can_be_written`、`t153_an_unrecorded_failed_run_pauses_and_keeps_its_error`。
- 相关未解决（T153 `[!]`）：规则版本复用调度起点 `since`，同一毫秒内两次保存或时钟回拨后重新开启时，新规则的首次运行会推后，周视图与倒计时随之指向推后的时刻（如 08:59:59.999 同一毫秒改为每天 09:00，当天这次漏跑，周视图少当天一块，倒计时指向次日）；本条 `[x]` 只覆盖所列测试的正常场景。

### 72. 界面设计规则，五平台真窗口 — `[!]`

- `app/src/ui/design.props.test.tsx`（`827ff6d`）：无头 11/11；`--target windows` 11/11；`--target macos` 11/11；`--target android`（emulator-5554）11/11；`--target ios`（模拟器）10/11，句中 `@` 失败（与 0.1.3 相同，原因未归到产品或驱动）。
- 未通过：`--target linux` 2/11。Omarchy 的 Hyprland 不接受改窗口尺寸（要 720×480 得 1256×751），9 个尺寸场景失败，与 0.1.3 同因（I69）。Linux 真窗口上的改尺寸与滚动未经验证。
- Windows 真窗口实拍（1280×800，浅色与深色，临时测试截图存 `.tmp/`，不入库）：布局、自动化页（周视图、倒计时、编辑器）、技能页（agent 标签）、MCP 页、连接页（部署主键为强调色白字）、停靠面板、侧栏、git 栏、输入卡片；未见截断、重叠、错误换行；深色底为 (10,10,10)，非纯黑。屏上另有夹具自带的调试按钮与日志文字，不属于应用。
- `MobileShell.test.tsx` 在 `--target android`：77 条中 2 条通过，包括 T163「a finger drag inside a long prompt scrolls its text and does not take the page back」（长提示词手指拖动滚动）；其余 75 条按宽度开窗，NSH 0.10 在 Android 上拒绝 `width`，这些在无头运行中通过。

### 73. 工具行、审批卡键盘、菜单回车、停止失败、排队编辑、git 栏草稿 — `[x]`

- `app/src/flow/Flow.test.tsx` 与 `model.test.ts` 的 T165 两条， `core/src/acp/event.rs` `keeps_terminal_output_and_exit_from_meta`；`app/src/composer/Approval.test.tsx` T166 三条；`app/src/composer/Extras.test.tsx` 与 `Queue.test.tsx` 的 T167 七条；`app/src/panel/GitBar.test.tsx` T169 四条。
- T165 追加复审通过：行上的 +/- 等于打开后视图里的 `+`、`-` 行数（上限内按最小 diff，超出按整段 hunk），`model.props.test.ts` 的 T165 属性测试比对两者，文件逆序不变。

### 74. fsync、令牌权限、UNC、http hub、checkout 凭据、钉住的 NSH、行数 — `[x]`

- `core/src/home.rs` 原子写对文件与目录 `sync_all`，`a_written_file_grants_only_the_current_user`（Windows）；`core/src/dirs.rs` `network_paths_are_refused`；`core/src/remote.rs` `normalize_base` 只收 https 与回环 http，`app/src/settings/connection.test.ts` 同规则；`core/tests/packaging.rs` `every_release_checkout_drops_its_credentials`；依赖 NSH 的测试用 `.tmp/nsh` 里钉住的版本（T143 起；T171c 起为 0.10.1），三台机器的复跑都先装它。
- 行数：手写文件（除锁文件、生成的协议类型与语料）没有超过 1000 行的（`git ls-files` 逐个统计，T171）。

### 75. 发布 0.1.4 — `[x]`

- 流水线 50853043951（签名 tag `v0.1.4`，提交 `f2e8248`）：ios、windows、macos、linux、manifest 全部成功；本机 Android 包上传后重跑 manifest 成功。
- `latest.json`：版本 0.1.4，含 `windows-x86_64`（`Ely-0.1.4-windows-x86_64.zip`）、`macos-aarch64`（`Ely-0.1.4-macos-aarch64.tar.gz`）与 `android`（`Ely-0.1.4-android.apk`），三个链接都可下载。
- 发布页附件：`.dmg`、Windows `.exe` 与 `.zip`、macOS `.tar.gz`、Linux `.AppImage` 与 `ely_0.1.4_amd64.deb`、Android `.apk`，都可下载；`releases/latest` 指向 `v0.1.4`；发布页正文（中英）由 writer 写，含「手机与桌面须一起更新」与已知问题。
- TestFlight：ios 任务上传 0.1.4 build 1，App Store Connect 处理结果 VALID。
- Android：`versionName` 0.1.4，签名证书 SHA-256 `a0dd3e56…64ba` 与 0.1.3 相同；`versionCode` 仍为 1。
- 未做：应用内更新 0.1.3 → 0.1.4 的实机核对（本机运行着用户的 0.1.3，更新由用户触发）。

## 0.1.6（76–97）

日期：2026-12-22。状态含义同上。来源是用户 2026-12-21 的界面问题清单（`TASKS.md` 第 11 节，假设 A102–A107）；每条桌面与手机同改，注明的除外。截图由临时测试在 Windows 真窗口、Android 模拟器（emulator-5554）与 iOS 模拟器上拍，存 `.tmp/`，不入库；屏上另有夹具自带的调试文字。
复跑（T198）：
- Core 自 0.1.5 起只改了版本号。全量在提交 `5f5546b`（NSH 0.10.1、组件库 0.3.4）；其后唯一的产品改动是自动化编辑器数字框的宽度，应用侧在三台机器上重跑。
- Windows 本机：Core 44 组 487 通过、3 失败（11 忽略）；clippy 通过；最终代码 `nsh check` 通过、`nsh test .` 851/851；ely-app 8/8、ely-tailscale 14/14、tailnet 通过。3 条失败：两条「禁止读取的文件夹」因本次会话有管理员权限、Git Bash 给子进程开了备份特权，拒绝规则不生效，从 PowerShell 单独跑通过；一条是第 18/19 条的端到端测试，见下。
- Mac：Core 44 组 508 通过、2 失败（12 忽略）：第 18/19 条，与 `permission_props.rs` I38 一条（满载时 pwsh 有一次没起来，单独重跑 5/5）；clippy 通过；最终代码 `nsh check` 通过、`nsh test .` 852 通过、1 跳过；ely-app 9/9、ely-tailscale 14/14、tailnet 通过。
- Omarchy：Core 44 组 515 通过、1 失败（12 忽略）：第 18/19 条；clippy 通过；最终代码 `nsh check` 通过、`nsh test .` 852 通过、1 跳过；ely-app 9/9、ely-tailscale 14/14、tailnet 通过。
- 第 18/19 条三台同因：0.1.5 的 T173 把吊销提示移到空状态，端到端测试还在等旧位置；改后三台单独重跑通过。
- 真窗口与模拟器（`ui/design.props.test.tsx`，11 条）：Windows 11/11、macOS 11/11；Android 整套 8/11，3 条在模拟器上 10 秒内没画出画面，逐条单独重跑都通过；iOS 10/11，句中 `@` 失败（与 0.1.3 起相同）；Linux 1/11，Omarchy 的 Hyprland 不接受改窗口尺寸（I69），Linux 真窗口上的改尺寸与滚动未经验证。
- 以上整套之后，测试文件又改过一次（被周视图裁掉一部分的块按可见部分查重叠）。改后重跑：无头 11/11，自动化相关 3 条在 iOS、macOS、Android、Windows 真目标各 3/3；整套真目标没有再跑。
- 端到端：`acceptance_23_and_24_desktop_native_target` 在 Windows 与 macOS 真窗口通过（T85 加右侧面板后首次重跑）；`acceptance_24_mobile_native_target_via_cloudflare`（`t46_platform_mobile`，自己起本地 Wrangler）在 iOS 模拟器与 Android 模拟器通过。
- 未跑：`mobile-cloudflare.test.tsx` 要真实 hub 与 47391 端口上的控制端，控制端不在本仓库；它本次改的一行（吊销提示的位置）没有跑过，同样的改动在 `t45_cloudflare_mobile` 里已随第 18/19 条通过。

### 76. 中文用户消息粗细一致；界面用 IBM Plex Sans SC，代码等宽用 Maple Mono NF CN — `[x]`

- `ui/design.props.test.tsx` 与 `flow/Flow.test.tsx`「Markdown uses only weights the shipped fonts have」、`panel/FollowupPanel.test.tsx`：文字只用随包的字重（Plex 400、500、700，Maple 400）。用户原话两条在 Windows、macOS、Linux 真窗口与 Android、iOS 模拟器截图，笔画粗细一致。
- 冷启动：Windows 多约 0.2 秒；Android 模拟器波动大于差别，量不出。安装包大 20–30 MB，各平台大小见第 97 条。
- 例外（A102）：组件库 0.3.4 把字体写死在组件里，删除会话与回退确认两个对话框、每个自动化行的下次运行（`Countdown`）、周视图（`WeekView`）仍是它自己的字体；改组件库要在本仓库外发版，未做。

### 77. 模型名各处用 agent 报的显示名，id 只在读屏标签 — `[x]`

- `composer/model.test.ts` A103、`settings/WorkflowsPage.test.tsx` A103，以及输入区、追问、自动化、Worker 列表、设置页的断言；Windows 与 Android 截图。
- 例外（A103）：目录还没到，或同一 agent 有两个模型重名时，显示 id。

### 78. 连接页已连接时没有登录键；账号正文字号、灰色 — `[x]`

- `settings/ConnectionPage.test.tsx`；Windows 与 Android 截图。Cloudflare 的 Connect 同样在已连接时隐藏，改地址或填配对码后出现。

### 79. 不是 Git 仓库：一行灰字，只出现一次，没有解释 — `[x]`

- `panel/GitBar.test.tsx`、`panel/Dock.test.tsx`、`panel/FilesPanel.test.tsx`；真正的 git 错误仍显示。Windows 与 Android 截图。

### 80. 每个画面最多一个橙色实心键；新会话是普通行；添加类是次要键；不能按的键中性灰 — `[x]`

- `ui/accent.test.tsx` 逐画面数强调色键；`tree/SessionTree.test.tsx` A104。开关、选中标签、未读点不算（A104）。Windows 与 Android 截图。

### 81. 等宽只留代码、路径、快捷键；机器名正文半粗、原大小写、短名 — `[!]`

- `tree/model.test.ts` A105、`tree/SessionTree.test.tsx` T178、`flow/model.test.ts`；Windows 与 Android 截图。
- `[!]` 原因：审查第 3 轮未过，一条（标题末尾换行时说明文字被判为命令）其后已修并加测试，未再过审。已知漏判：agent 改写、截断或加前后缀的命令标题显示为正文字体。

### 82. 命令面板只有输入框与列表，背后纯色半透明遮罩（桌面） — `[x]`

- `commands/Palette.test.tsx` 无头与 `--target windows` 各 4/4；Windows 深浅两色截图。

### 83. 自动化页：没有自动化时一行加一个 +；有计划运行才有周视图，无外框 — `[x]`

- `automations/Automations.test.tsx` T185 四条；Windows 与 iOS 截图。手机按 A89 没有 +。星期行下的粗线写死在组件库里，未改。

### 84. 输入区：一个胶囊加一个开关组；未选强度不显示占位；1440 宽一行 — `[!]`

- `session/SessionView.test.tsx`「a 1440 pt window keeps the row…」、`composer/Approval.test.tsx`「a draft with no agent to pick…」；Windows 1440×900、Android 与 iOS 截图；端到端 `acceptance_t44`、`acceptance_17`、`acceptance_8`。权限模式也在面板里，不是「自动」时写在胶囊上。
- `[!]` 原因：审查第 3 轮未过，一条只涉及端到端测试的等待，其后已修并重跑通过，未再过审。

### 85. 侧栏只有未读与运行中显示点；没有「3/3」类数字 — `[x]`

- `tree/SessionTree.test.tsx` T183；Windows、Android 与 iOS 截图。用户说的是会话行的符号与侧栏的「3/3」；另有两处是我们的决定：机器卡的状态点去掉（状态在读屏标签，连不上时侧栏顶部有文字），Goal 的清单计数界面上不再显示。

### 86. Agent 版本号只显示 x.y.z — `[x]`

- `settings/agents.test.ts` T189（含用户列的 4 个原始字符串）、`settings/AgentsPage.test.tsx`；`acceptance_8` 对本机 10 个真实 CLI 通过。原始字符串在桌面悬停提示与读屏标签。

### 87. 没有 Worker 的会话不显示 Workers 标签 — `[x]`

- `panel/Dock.test.tsx` 与 `panel/BottomDrawer.test.tsx` 的 T190；iOS 截图有与没有 Worker 两种抽屉。

### 88. 文件树：点开头的排后并变淡 — `[x]`

- `panel/files.test.ts` 与 `panel/FilesPanel.test.tsx` 的 T191；Windows、Android 与 iOS 截图。有改动的文件仍置顶。

### 89. 技能页只列名字与开关，描述点开或悬停；没有「User skills」 — `[x]`

- `settings/SkillsPage.test.tsx` 的 T192；Windows、Android 与 iOS 截图。

### 90. 没设快捷键的格留空，悬停出「设置」（桌面） — `[x]`

- `settings/Settings.test.tsx` T193；Windows 深浅两色截图。

### 91. 桌面通知与版本卡片在通用页；主题卡是随当前深浅的小色块，名字正常大小写 — `[x]`

- `settings/Settings.test.tsx` T194；Windows 深浅两色、Android 与 iOS 截图。「浅色下预览仍是深色」在旧代码里没有复现，原因没查明；新色块两种深浅都核对过。

### 92. 每种语言用自己的写法 — `[x]`

- `settings/Settings.test.tsx` T195；`mobile/MobileApp.test.tsx` T195：系统语言为 `zh-CN`、`zh-Hans`、`zh-Hans-CN`、`zh-Hans-US` 时首次启动都是中文（此前只有 `zh-CN` 是）。

### 93. 右侧面板开关是「右侧栏」图标（桌面） — `[x]`

- `chrome/DesktopLayout.test.tsx`；Windows 真窗口截图。

### 94. 工作流强度是下拉 — `[x]`

- `settings/WorkflowsPage.test.tsx` T187 五条；Windows、Android 与 iOS 截图。下拉列 agent 当前模型的强度，别的模型独有的档位不在其中（协议不下发）。

### 95. 上下文用量平时只有圆环，悬停出百分比，手机点按 — `[x]`

- `composer/Extras.test.tsx` T188 六条；Windows、Android 与 iOS 截图。

### 96. 桌面端启动时换掉别的版本的 Core（T175） — `[!]`

- 打标签前的本地打包实测（2026-12-22，提交 `0fc5b4f`，隔离的用户目录；为让应用读得到隔离目录，测试包比发布包多一项 `fs.read` 授权，Windows 上另换了 id 并关掉单实例，以免碰到用户正在用的 Ely）：Windows 与 Mac 上，没有 Core 时应用 2 秒内拉起随包的 0.1.6 并连上；跑着 v0.1.5 发布包的 Core 时，1–2 秒换成 0.1.6，旧 Core 退出，只剩一个 Core，应用连上。包里的界面是 Plex 与 Maple（截图）。
- `[!]` 原因：审查用尽轮次未过，最后一轮的问题其后已修，未再过审，见 `TASKS.md` T175。

### 97. 发布 0.1.6 — `[x]`

- 流水线 50967761913（签名 tag `v0.1.6`，提交 `cc293e1`）：ios、windows、macos、linux、manifest 全部成功；本机 Android 包上传后重跑 manifest 成功。
- `latest.json`：版本 0.1.6，含 windows-x86_64、macos-aarch64、android 三项；三个文件都下载核对过大小，Windows 与 macOS 另核对 sha256（android 一项没有 sha256 字段）。发布页 10 个附件都可下载，`releases/latest` 指向 `v0.1.6`，正文（中英）由 writer 写。
- 大小（0.1.5 → 0.1.6）：Windows 安装程序 40.5 → 61.0 MB，macOS dmg 49.3 → 77.5 MB，AppImage 43.4 → 69.5 MB，deb 47.5 → 74.4 MB，APK 79.2 → 106.1 MB；更新说明写约 20–30 MB。
- TestFlight：0.1.6 build 1，VALID。Android：`versionName` 0.1.6，`versionCode` 仍为 1，签名证书 SHA-256 `a0dd3e56…64ba` 与 0.1.5 相同。
- 启动实测：发布的 AppImage 在 Omarchy（隔离的用户目录）2 秒内拉起 Core 并连上，界面字体正确；Windows 与 Mac 见第 96 条（本地打包，不是流水线产物）。
- 未验证：发布版 APK 的启动。本机模拟器是 x86_64，靠翻译跑 arm64，`libtailscale.so` 里读 ARM 寄存器的指令触发 SIGILL；0.1.5 的 APK 在同一处崩，两版该文件逐字节相同。手机界面与流程在模拟器上用 NSH 测试宿主验证过（不含 `libtailscale.so` 的初始化）。
- 发布后更正：发布页写明 0.1.1 及更早的 Core 说不出自己忙不忙，macOS 与 Linux 上会被直接中断，Windows 上安装目录外的要手动关。应用内更新提示（`packaging/notes/`，随标签签进 `latest.json`）仍写「正忙时等空闲再换」，对这些旧 Core 不成立，改它要重新发版，留到下一版。
- 未做：应用内更新 0.1.5 → 0.1.6 的实机核对，本机运行着用户的 0.1.5，更新由用户触发。

### 98. 长模型名看得全：桌面悬停出全名，手机换行（T200，0.1.7） — `[x]`

- `composer/Composer.test.tsx` T200：桌面菜单行、下拉按钮与胶囊三处悬停出全名，装得下的名字没有提示；iOS 与 Android 布局上菜单换行且每行都在菜单里。Windows 真窗口与 Android 模拟器截图。
- 手机上底部胶囊仍一行，点开面板看全名。看不到全名的两处：手机离线时胶囊按不开；追问里已停用的会话模型仍一行（全名在同一会话的输入区面板与读屏里）。
- 全量：Windows 854/854（打标签前，应用代码与标签相同）；发布提交 `fcec006` 上 Omarchy 与 Mac 各 855 过、1 跳过。

### 99. 发布 0.1.7 — `[x]`

- 流水线 50980702784（签名 tag `v0.1.7`，提交 `fcec006`）：ios、windows、macos、linux、manifest 全部成功；本机用同一提交打的 Android 包上传后重跑 manifest 成功。
- `latest.json`：版本 0.1.7，含 windows-x86_64、macos-aarch64、android 三项；三个文件都下载过，Windows 与 macOS 的大小与 sha256 相符（android 一项没有这两个字段）。发布页 10 个附件都可下载，`releases/latest` 指向 `v0.1.7`，正文与应用内更新提示（中英）由 writer 写，都写明 0.1.1 及更早的 Core 怎么处理。
- TestFlight：0.1.7 build 1，VALID。Android：`versionName` 0.1.7，签名证书 SHA-256 `a0dd3e56…64ba` 与 0.1.6 相同。
- 启动实测：发布的 AppImage 在 Omarchy（隔离的用户目录）2 秒内拉起 0.1.7 的 Core 并连上。Windows 与 macOS 的 0.1.7 包没有启动实测，启动路径的代码与 0.1.6 相同（第 96 条）。
- 未验证：发布版 APK 在真 ARM 手机上的启动（原因见第 97 条）；应用内更新到 0.1.7。

### 100. 完全访问权限模式（T202，0.1.8） — `[!]`

- `core/tests/session_permit.rs` T202 十条，前两条：有完全访问模式的测试桩切过去、批准请求、每轮重设，重启后切到「自动」「计划」「询问」都回到该在的模式；没有这种模式的只批准请求。`acp/client/tests.rs` T202 按 8 个 agent 的模式表核对选中的模式。另八条：两种模式分属会话模式与配置项、两处切换在重启后都能回来、原模式与切换目标同名、agent 换了默认模式时 Ely 不发切换、声明了主会话模式的 agent 离开计划后回到主模式、续接后仍报告完全访问的 agent 每次都被设回、重启后先「询问」再「计划」也回得来、主模式只在配置项里时离开完全访问仍回到主模式。
- 真实 agent（Windows，经 `Sessions`，除注明外每步之间重启）：codex 八步（完全访问、自动、计划、完全访问、询问，不重启接着计划、询问，再重启后询问），依次设为 `agent-full-access`、`agent`、`read-only`、`agent-full-access`、`agent`、`read-only`、`agent`、`agent`，每轮都正常回答，跑的是最终代码（它在回到 `agent` 后续接仍报告 `agent-full-access`）；agy 没有完全访问模式，五轮正常（第 2 轮送审的代码，最终代码没有重跑）；claude 的模式切换都被接受，但测试进程里没有登录，没有跑完一轮。
- 全量（最终代码，版本 0.1.8）：Mac 与 Omarchy 的 clippy 通过，Core 各 521、527 过、0 失败，应用各 858 过、1 跳过。Windows：应用 857/857（之后应用代码只改了版本号）。Windows Core 在第 3 轮送审的代码上跑过会话、权限、追问、自动化、测试桩与自检相关的 11 个测试文件，全过；单元测试一次跑有 4 条失败，单独重跑 3 条通过，`find_answers_within_two_seconds…` 在 CPU 100% 时用了 4.2 秒，没有在空闲时重跑，查找代码自 0.1.7 未改。`permission_props` 设 `WINELOADERNOEXEC=1` 后 5/5（Git Bash 登录脚本会多调一次 git），权限规则自 0.1.7 未改。
- 界面：`Approval.test.tsx`、`Automations.test.tsx` T202（中文界面胶囊写「完全访问」）；Windows 真窗口与 iOS 模拟器截图。
- 未实测：devin（有 `bypass`，未登录，只测了切换与续接）、droid 与 kimi（模式取自安装包）、grok（未登录，读不到模式）、omp（无凭据）。
- `[!]` 原因：审查第 3 轮未过，3 条已在其后修复、未再过审，见 `TASKS.md` T202。
- 「询问」不切 agent 的模式：agent 自己默认就是完全访问时（实测本机 Windows 的 claude、Mac 的 codex），选「询问」不会问。

### 101. 发布 0.1.8 — `[x]`

- 流水线 51247124551（签名 tag `v0.1.8`，提交 `81e0c8e`）：ios、windows、macos、linux、manifest 全部成功；本机用同一提交打的 Android 包上传后重跑 manifest 成功。
- `latest.json`：版本 0.1.8，含 windows-x86_64、macos-aarch64、android 三项；三个文件都下载过，Windows 与 macOS 的大小与 sha256 相符（android 一项没有这两个字段）。发布页 10 个附件都可下载，`releases/latest` 指向 `v0.1.8`，正文与应用内更新提示（中英）由 writer 写。
- TestFlight：0.1.8 build 1，VALID。Android：`versionName` 0.1.8，签名证书 SHA-256 `a0dd3e56…64ba` 与 0.1.7 相同；文件大小与 0.1.7 恰好相同（106,102,636 字节），逐项比对过：前端包与两个架构的 `libnsh.so` 都不同，只有 0.1.8 的前端包含 `composer.permission.full`。
- 启动实测：发布的 AppImage 在 Omarchy（隔离的用户目录）2 秒内拉起 0.1.8 的 Core 并连上。
- 未验证：Windows 与 macOS 的 0.1.8 包没有启动实测；发布版 APK 在真 ARM 手机上的启动（原因见第 97 条）；应用内更新到 0.1.8。

### 102. 对话流只折叠工具调用，长会话加载（T204） — `[!]`

- `flow/Flow.test.tsx` A109：思考、文字、回答直接显示，每个工具调用是收起的一行，运行中的那行与末尾的「处理中」有微光，桌面与手机两种布局。Windows 真窗口按两种尺寸截图；手机模拟器没有截图。
- `net/core.test.tsx` A110：主线程每次读都有新事件时，Worker 在主线程到了一页后就打开。`Flow.test.tsx` A110：一轮有 600 个调用时打开不自行往前读，滚到顶部才读一页。
- `core/src/store.rs`：`a_page_anywhere_reads_only_its_own_events`、`text_under_the_names_of_encoded_bytes_is_kept`、`image_bytes_in_a_tool_call_are_neither_stored_nor_sent`（新写入、读回与旧文件三路一致，文字与工具输入不动）。
- 用户的会话实测（25,980 条事件、291 MB，Windows，release 构建）：在开头、四分之一、中间与末尾各往后、往前读一页 200 条，都在 29 毫秒以内；改前每次续读要扫完整个文件（264 MB 时 2.3 秒）。按记录推算，一页的中位大小从 2.2 MB 降到 0.34 MB。没有在真手机上实测。
- `net/core.test.tsx` A110 穷举：在途的读有 8 种回答，后面排着 0、1、3 次读，其间有无推送，共 48 种，打开 Worker 都不等后面的读。`store/props.rs` `b662_only_base64_is_left_out`：只有解得开的 base64 被换掉，换行位置不限，改一个字符就原样保留。
- 全量：Omarchy 在最终代码上 clippy 通过，Core 44 组全过，应用 857 过、1 跳过。Mac 在第 3 轮送审的代码上同样全过，其后的修复没有在 Mac 上重跑。Windows：clippy、类型检查、store 22 项与 `core`、`pages`、`core.sessions` 三个文件的测试通过；`Flow.test.tsx` 39 条里 8 条超时（CPU 被别的程序占满），没有跑全量。
- `[!]` 原因：审查第 3 轮未过，4 条已在其后修复、未再过审，见 `TASKS.md` T204。

### 103. 10 万条消息的对话流（T205，提交 `0567228`） — `[!]`

- Omarchy、应用真实引擎 release、无头，`app/src/.e2e/flow_perf.test.tsx`：每来一个事件的中位耗时，200 条 0.61 → 0.49 ms，4,000 条 2.63 → 0.55 ms，100,000 条 38.07 → 0.60 ms；含绘制的一帧，100,000 条 55.7 → 18.0 ms。10 万条约快 63 倍；200 条时画一行也要约 0.5 ms，是下限，所以没有到 100 倍。
- 性质测试 `flow/model.props`、`flow/paging.props` 与 `flow/small.props`：裁剪、续读、计划卡与改动卡。
- 真窗口：Mac 上消息涌入时一直跟到最新一行、旧行会丢掉；iOS 模拟器同样，截图里最后一行完整可见。Windows、Android 与真机没看。
- 全量：Mac 与 Omarchy 应用各 900 过、1 跳过。
- `[!]` 原因：第 3 轮剩一处例数写错，其后已改、未再审，见 `TASKS.md` T205。

### 104. 界面、设置与网络的审计修复（T207、T208，提交 `e7c1f3a`） — `[!]`

- 每个修过的 bug 有性质测试，编号见 `docs/invariants.md`。全量：Omarchy 应用 926 过、1 跳过；手机端 Rust 扩展 16 过，Android 两个架构与 iOS 编译通过。
- 真窗口：设计测试在 macOS 与 iOS 模拟器上各 11/11。iOS 上从 0.1.3 起失败的一条是模拟器的拼音输入法改了测试逐字输入的字，测试改为粘贴。
- T207 第 3 轮过审。`[!]` 原因：T208 第 3 轮剩 1 条，其后已修、未再审，见 `TASKS.md` T208。
- 未验证：Windows 真窗口、Android 模拟器与真机。

### 105. 发布流水线、打包脚本与文档（T209，提交 `166a49d`） — `[!]`

- `core/tests/packaging.rs`、`installer_props.rs`、`script_props.rs`：以桩工具空跑发布脚本、安装程序结束进程的命令与 iOS 打包，Mac、Omarchy 与 Windows 都过；hub 9/9（含模拟日），tailnet 全过。
- 文档：`AGENTS.md` 51 → 约 8 KB，`TASKS.md` 351 → 约 30 KB；删去 `docs/tasks-history.md`、用完的实验脚本与线框图，内容在 git 历史（提交 9a595aa）。
- 未验证：新流水线真正写 GitHub 的步骤，要到下次发版。
- `[!]` 原因：第 3 轮剩 5 条，其后已修、未再审，见 `TASKS.md` T209。

### 106. 前端合并与大数据量提速（T212，提交 `f96d9a0`、`e9da842`） — `[!]`

- 大数据量（Omarchy、release、无头，主线程最长一次不让出的中位）：100 万字以 `/` 开头的草稿按键 753 → 11.6 ms，500 个模型打开 346 → 40 ms，开合 2 万个文件的文件夹 349 → 7.9 ms，展开 1 MB 终端输出 79 → 3.1 ms；1,000 个会话的侧栏打开 178 → 21 ms、来一次更新 4.7 → 2.7 ms。
- 合并：菜单与药丸、遮罩、返回键、拖动调宽、`catalog` 的两套请求各剩一套；没有别处引用的 49 个 `export` 去掉关键字。
- 性质测试约 50 份，每种情形计观察到的次数，0 次即失败（`src/tally.ts`）。
- 全量：Omarchy 与 Mac 应用各 1032 过、1 跳过（`f96d9a0`）；`e9da842` 只删关键字，Mac 上类型检查与 141 个相关测试文件过。
- 真窗口：提交后的最终代码（`e9da842`），设计测试在 macOS 与 iOS 模拟器上各 11/11；iOS 上其中 2 条只在桌面有内容，直接通过。
- 已知限制：单条回答超过 10 万字时打开会卡（A114）。未验证：Windows 真窗口、Android 模拟器与真机，归 T213。
- `[!]` 原因：第 3 轮剩 7 条，其后已修、未再审，见 `TASKS.md` T212。

### 107. Core 的审计修复、提速与后端性质测试（T206、T210 后端，提交 `4505a8e`） — `[!]`

- 修好的 bug 与对应测试见 `docs/invariants.md`。影响较大的：MCP 检查泄露密钥；旧 `link.json` 让 Core 起不来；子文件夹会话撤销回退报错；自动 git 会执行仓库的 filter、hooks 与子模块的 filter；追问用错模型；同一秒两次回退分不清；Windows 上只读的 Worker 会运行仓库里冒名的 `git.bat`。
- 启动（Mac、release，150 MB 的线程，三轮中位数）：463–631 → 4.6–8.8 ms；一轮里 400 次用量更新加 100 条命令，推送 17.8 MB → 约 0.15 MB；普通会话每轮写盘 4 → 2 次。
- 代价：自动 git 每次操作多 1 个进程，5 个子模块时检查点 14 → 40 个；归 T216。
- 真实 agent：codex 0.179.0 上追问的 7 种换模型与强度都对。Claude Code 没登录，没试。
- 全量：提交的代码（树 `12e0d0c`）Core 在 Mac 624 过、1 失败，Omarchy 628 过、2 失败，各 12 跳过，clippy 干净；应用在 Mac 1030 过、6 失败、1 跳过；tailnet 过，hub 在 Mac 11 过、1 失败。失败的都单独重跑过：Mac 的 1 条是编译副本缺 hub 的依赖包，补上后 2 遍全过；Omarchy 的 2 条是调试版的计时测试，同样的代码在另一次全量与单独重跑里通过；应用的 6 条是 Mac 负载近百时撞上时限，在空闲的 Omarchy 上全过；hub 的 1 条没查明原因，在 Omarchy 上连过 4 遍
- 同一提交带着 T214 的第 2 版（没过审，任务保持未完成，过审前不发布）；不含 T215。
- 未验证：真的断电、真正发布到 GitHub、经 hub 的真机远程。
- `[!]` 原因：T206 第 3 轮剩 4 条、T210 后端第 3 轮剩 4 处测试，其后已修、变异都抓到，未再审，见 `TASKS.md`。

### 108. 启动只读线程末尾、坏会话跳过（T214，提交 `d2cab65`） — `[!]`

- 启动时每条线程只从末尾读到最后一轮：150 MB 的会话在 Mac 上 5–9 ms（整读 463–631 ms）。
- 读不出的会话跳过，其余照常打开；它的文件字节与权限都不变，除了缺的 Worker 文件可能留下一个空文件。hello 列出编号与原因，至多 256 KiB，其余给出个数。
- `session.json` 里的数字多大都不会让 Core 起不来：样例列全字段，以后加字段不补就编不过；线程末号大于文件长度的拒绝打开。
- 变异：最后一版 19 个，在 Omarchy 上全部抓到。
- 全量：提交的代码（树 `c823e12`）Core 在 Mac 628 过、Omarchy 633 过，各 0 失败、12 跳过，clippy 干净。
- Windows：相关目标在 CPU 占满时 5 条超时，单线程重跑都过，其中 1 条（i08）单独跑先又失败一次。
- 已知限制见 A113。
- `[!]` 原因：第 3 轮剩 6 条，其后已修、变异都抓到，未再审，见 `TASKS.md`。

### 109. 本机连接合并推送（T215，提交 `a743066`） — `[!]`

- 真 Core、假 agent，Omarchy、release，延迟为中位 / 95% / 99.9% / 最大 ms（最后一版，一遍，负载 3–6）：
  - 每秒 60 个：文字 1 / 1 / 63 / 63（301 条里最慢的一条，原因没查），终端 1 / 1 / 8 / 8。
  - 每秒 3,000 个：文字 6 / 10 / 11 / 15，停下后 22 ms 追平；终端 6 / 10 / 12 / 12，36 ms。改前 6.5–14 秒。
  - 每秒 3,000 个且每秒一次状态推送：6 / 10 / 21 / 28，22 ms；且不停往上翻页：1 / 4 / 16 / 38，72 ms。都不丢不重。
- 0.1.8 的客户端代码连新 Core 实跑过第 1 版，每秒 3,000 个不丢不重；最后一版没再跑。
- 变异：第 3 轮后的 9 项与之前的 17 项都抓到。
- 全量：Core 在 Mac 640 过、0 失败，Omarchy 644 过、1 失败，各 12 跳过，clippy 干净（树 `10d4ea5`）。失败的是 `session_config` 的一条，查实为测试助手的旧竞态：`session.send` 的回复比整轮还晚到时，助手会清掉已收到的 `waiting`；让回复晚 300 ms，改动前的 `d2cab65` 同样失败。改助手后同样的延迟下通过，提交的代码上该文件 3 遍全过。
- 未验证：Windows 上这一版、真窗口、真机、经 hub 的真机远程。
- `[!]` 原因：第 3 轮剩 10 条，其后已修、变异都抓到，未再审，见 `TASKS.md`。

### 110. 旧 bug 的性质测试与随之查出的 bug（T217，提交 `cfecf7d`） — `[!]`

- 总账：修过的 bug 735 个。有性质测试 607，只有固定例子 105（逐个写了为什么不值得推广），部分覆盖 2（B102、B103，当年没记下出错的位置），没守住 4，不适用 17（如功能已删）。
- 没守住的 4 个：B073、B182、B183 是动效，无头测试读不到动画中途的值；B661 只在真窗口加高负载时出现。
- 这一批名下的旧 bug 逐个放回去实跑，对应的测试全部失败；多数只放回去跑过一次。
- 随之查出并修好：追问设模型（B732）、Worker 启动（B734）、自动起标题（B735）没有上限，agent 不回应时会一直等，现在 300 秒；强度清不回默认（B733）。
- 已知限制：用短名启用的模型、换模型的请求还没得到回应就停止，这两种情形强度仍清不回默认，不会跑在错的强度上；放弃自动标题时不通知 agent 停下。
- 全量（定稿，叠了 T218 b，树 `1516665`）：Omarchy 上 Core 691 过、0 失败、13 跳过，clippy 无错。应用在定稿前一版（其后只改了一条设计测试）Omarchy 1051 过、0 失败、2 跳过。
- Mac：定稿的 Core 全量还没有结果。前一版 680 过、1 失败、13 跳过，失败的是 2 万个文件的计时测试，单独重跑 3 遍都过；应用 1047 过、4 失败、2 跳过，负载约 90 时撞上时限，单独重跑都过；tailnet 与应用扩展都过。
- Mac 上 `config_steps` 挂死过一次，查实是 Core 的旧 bug（V151，T219 在修），不是这份测试的错。
- 没查明：应用在 Omarchy 上有一次 `FollowupPanel` 的 T211 失败，没留下原文；其后单独 3 遍、加压 24 遍、整套一遍都没再出现。
- 未验证：Windows 上整套没跑，只跑了改到的一部分。
- `[!]` 原因：第 3 轮剩 9 条，其后已修、逐条实跑，未再审，见 `TASKS.md`。

### 111. 工作流的角色用不了时说清楚（T218，a 提交 `09be10d`，b 随本条提交） — `[x]`

- 角色的模型没启用，或 agent 停用、不可用、没声明时，新建会话与中途开 Swarm 说出是哪个角色、哪个模型或 agent；从 Core 的 4 句原文读出，读不出就用原来的文案，Core 有测试固定这 4 句。
- 模型已启用但 agent 现在不提供时，主会话、追问、Worker 都说「model … is not offered by this agent」。
- 全量：a 应用在 Omarchy 与 Mac 各 1042 过、0 失败；b 与第 110 条同一份（Omarchy，691 过、0 失败）。
- 手机宽 320 时中英两句都换行、不越界（无头）。
- 未验证：真窗口与真机上这两句提示、Windows、真实 agent。

### 112. macOS 上 Core 不再因 agent 继承管道而卡死（T219，随本条提交） — `[x]`

- 原因：macOS 上建管道与设「不继承」是两步，agent 恰好在中间启动就会带走 git 的输出管道，Core 一直等到那个 agent 退出。Core 起进程现在只经 `start.rs`，在 macOS 上一次只起一个；接入本机连接用同一把锁；先监听端口再续自检（B736，V151、V153、V159）。
- 复现与守护：`core/tests/start_races.rs` 在 Mac 上去掉锁 4 次全失败，定稿连跑 20 遍全过。绕开 `start.rs` 直接起进程由 clippy 拦下，发布流水线不跑 clippy。
- 第 3 轮过审；其后补了审查指出的两处测试小缺口，未再审。
- 全量（与 T220 a、d 同一份，树 `b96927538cda`）：Omarchy 上 Core 704 过、0 失败、13 跳过；Mac 697 过、0 失败、13 跳过，全程没有挂住；两台 clippy 无错。
- 已知限制：Core 向外建连有同类缝隙，最多让对端晚一点看到断开（V160）。先监听再自检的次序没有测试守。
- 未验证：真实 agent、真实应用。

### 113. 回退与撤销不丢文件，自动化不漏跑，部署失败原因不丢（T220，b、c 提交 `8151bf6`，a、d 提交 `9f9aec8`，e 随本条提交） — `[!]`

- a、d：回退、重试与撤销动文件前先查，会删掉或改写没有检查点收着的内容就整次拒绝，一个文件都不动，并列出路径（B737、B740–B743；V152）。没动过文件的撤销不再被误拒。
- b：同一毫秒两次保存或时钟回拨后不再漏跑（B738）。c：手动连接成功不再清掉别处刚失败的部署的原因（B739）。
- b、c 的全量（Omarchy）：693 过、2 失败，两条都是测试的问题，修后单独重跑通过；Mac 上只跑过 b 的相关测试。
- a、d 定稿：两份回退测试在 Omarchy 连跑 3 遍、Mac 1 遍全过。Windows 上最后跑的是第 3 轮送审版（10 条全过），其后 3 条修改没在 Windows 上跑过。
- 全量（与第 112 条同一份）：Omarchy 704 过、Mac 697 过，都是 0 失败、13 跳过，clippy 无错；Windows 的 clippy 在两份测试里有 2 处报错，修改随 e 提交。
- 用时：2 万个文件时，平常的回退测不出差别，撤销约多 80–95 ms。
- e：另外五种会丢文件的情形也整次拒绝或收进检查点：Windows 上的目录联接（B745）、`core.ignoreStat=true`（B746）、`ignore = all` 的子模块位置（B747）、稀疏检出（B748）、部分失败后的重试与撤销盖掉等长且保留修改时间的新内容（B749）。这几处在 v0.1.8 里就有。另修：重试遇到已变成链接的文件夹（B744）、未提交的文件连着几轮被改时每次重读整个仓库（B750）、以 CRLF 入库的文件加了 `text=auto` 后没动过的撤销被误拒（B758）。
- e 定稿（core/ 树 `ed069d6f2e00`）：Windows 上五份相关测试全过（`rewind_disk` 7、`rewind_races` 7、`session_props` 12、`files_props` 5、`checkpoint_props` 4），全仓 clippy 过。Mac 上四份回退测试 23 条全过，clippy 过；Core 全量只跑过 B758 之前的版本（702 过、0 失败）。Linux（WSL Ubuntu 26.04）全量 702 过、8 失败、13 跳过，clippy 过；8 条都不是产品问题（5 条缺 `jq`，3 条是与本条无关的旧测试写法，改法随后提交），补上后重跑全过。回退的随机测试另换种子跑 2,400 组，全过。
- e 的变异：B758 之前的产品上 10 处抓到 9（两处只有 Windows 抓得到）；没抓到的是换回索引时改用会重建的 `load`，造不出例子，只有推演。撤掉 B749、B750、B758 的修复，对应测试各自失败。
- 已知限制：V155–V158、V166、V167。
- 未验证：真实应用里点回退与撤销。
- `[!]` 原因：a、d 第 3 轮剩 3 条，e 第 3 轮剩 3 条（B758 与两处测试），其后都已修、逐条实跑，未再审。

### 114. 离线机器变灰、换登录不串会话、「全部启用」发完（T221，随本条提交） — `[!]`

- 桌面端经 Tailscale 的机器离线后变灰保留，本机自己的 Tailscale 掉线时同样；目录说离线的机器至多 60 秒拨一次，转为在线立即拨（B751、B752、B757、A117）。
- 换 Tailscale 登录后，同名机器先离开再按新机器加入，主区、代理页等 10 种界面不留旧登录的内容（`src/logins.test.tsx`，真 App）；登录名只交给本机助手，不发到 hub。
- 「全部启用」途中离开页面，其余照样发完，页面跟随共用的列表（B753）。
- 同批的 Core 小项：四处旧测试不再依赖文件夹次序、端口与接收时刻；绕开 `start.rs` 起进程由 clippy 报错；git 超时的报错不再只怪 `.gitignore`。
- WSL：前端全量 1095 条，失败的 14 条单独重跑过 12 条，另 2 条属未入库的 T224；提交的内容另验 App、logins、behind 等 6 份全过。Core clippy 无错，全量（只含小项）708 过、2 失败，2 条补装 wrangler、单独重跑后通过；T221 的 Core 部分跑了单元测试 346 条与 5 个集成目标，全过。
- 未验证：真的 Tailscale 与 hub、真窗口；最终版没在 Mac 上跑。
- `[!]` 原因：第 3 轮剩 5 条，其后已修、逐条实跑，未再审。

### 115. 对话流：无名调用、空白对话、追赶（T222，随本条提交） — `[!]`

- 工具调用的迟到更新并回原行，不再多出无名行；上一轮没结束的调用，结果晚一轮到也并回去（B754、B760）。
- 手上的事件没有一行可显示时自动往前读，直到有行（B759）。补读期间至多再排一个读（B755），删掉的会话放掉线程（B756）。
- 停在末尾时落后 1 万条读 2 次，原来 51 次（A118）；每事件用时 200 条到 10 万条都在 0.8–1.2 ms，新旧差别在波动以内。
- 已知限制：V169、V170、V172。未验证：真窗口、真机。
- `[!]` 原因：第 3 轮剩 1 条，见 TASKS T222，其后已修，未再审。

### 116. 侧栏、窗口布局、命令与键盘（T223、T224、T225、T231，随本条提交）

来源：alma（https://github.com/yetone/alma ，MIT，提交 ffd0e55），只借鉴布局与做法，没有搬代码。

- 侧栏三段（需要处理、运行中、文件夹）：打开着的会话不跳段，需要处理先露 3 个，滚过后留计数；可改为按时间排（今天、昨天、前 7 天、更早）。
- 桌面多选后批量归档、删除：只动按下确认时列着、机器在线的会话，失败的留着可再试。手机左滑会话行露出置顶与归档。
- 侧栏可收起，窗口太窄时自动收、够宽放回；停靠区默认 420，开合、标签、宽度各自存盘；标签带数量，放不下时全部只留图标。
- 对话宽度四档，默认 820；后退与前进走会话、自动化页与设置页，设置页连机器一起记。
- 命令面板搜会话；Ctrl/⌘+1–9 跳到侧栏第几行，被命令占用的数字不显示；Ctrl+Tab 切最近会话，输入框有焦点时也作数；停靠标签改用 Ctrl/⌘+Alt+1–4。
- 审查：两块各两轮，查出的都已修。真窗口：Windows 与 macOS，深浅色 × 1440 与 900 宽，12 项，修了 2 处（深色下多选对勾看不见、停靠标签名被截断）。
- 未验证：按住 Ctrl/⌘ 时的数字与连切、松开后数字是否消失（测试工具按不住修饰键）；左滑在模拟器与真机上的手感；Linux 真窗口。

### 117. 输入区与审批（T227，随本条提交） — `[!]`

- 审批选项竖排编号，数字键直接选，命令或改动在上方；输入框照常可用，放不下两者时审批卡顶替输入卡片。
- 防误批：全部作答只经 `composer/gate.ts` 一处。有没写完的东西、1 秒内改过字、审批显示不满半秒、会话被别的页盖住时不作数；分不清来源的按键盘规则。
- 提问卡（单选、多选、自填、多题分页）、中途发送、压缩上下文、状态行、粘贴与拖入、↑ 取回、菜单从按钮处长出。
- WSL：113 个相关测试文件全过。Windows 真窗口（夹具）：粘贴、拖入、数字键、↑/↓、双击与连按空格只答第一条、按下拖出后空格不作答。
- 变异：最后一批 10 处抓到 9 处；没抓到的是模型名的最小宽度，造不出差别。
- 已知限制：V176、V177。草稿里有字时，用键盘答审批要先按方向键或 Tab，再等半秒。
- 未验证：macOS、手机真机与模拟器；连真 Core 的整条路另写端到端验收。
- `[!]` 原因：第 3 轮剩 3 条，其后已修、逐条实跑，未再审。

### 118. macOS 上多行文字的行距（B761，随本条提交）

- 界面字体 IBM Plex Sans SC 自带一整个字高的行间距，CoreText 把它加在设定的行高之外：13 号字、行高 20 时实际 33。0.1.8 实测相同；更早的版本没测。
- 分发的字体文件不改；macOS 与 iOS 加载时把它清零再注册，NSH 会把清零后的副本写进系统临时目录。冷启动 6 次，从第一次布局起就是 Plex。
- macOS 真窗口与 iOS 模拟器实测：行高 16、20、24、33 改后都等于设定值，三个字重、中英混排、对话正文相同；Windows 同一矩阵不变。部分单行文字下移约 1 点，多行输入框的文字下移约 3.5 点并居中。
- 审查 1 轮，PASS。守护测试 `app/src/ui/lines.test.ts` 只在 macOS 真窗口上能测出这个问题，平时的全量守不住；平时能守住的是 `fonts.rs` 的单元测试。
- 打包后的 macOS 应用（没签名、没公证）：正文行距按截图量为 20 点，三个字重都是 Plex；包大 156 KB，没有重复的字体。
- 未验证：iOS 真机、打包后的 iOS、签名公证后的包、Linux 真窗口；iOS 上没有单独编 0.1.8，是用现在的代码去掉修复量的。

### 119. 轮次刻度（T230，随本条提交） — `[!]`

- 桌面上对话右缘为每条用户消息画一个刻度（至少 6 条，对话区不窄于 480、不矮于 200），悬停看首行与时刻，点了跳过去；没读过的从那条起重新读，再一页页补到末尾。
- 列表由 Core 的 `thread.turns` 给出：10 万条事件、5 千条用户消息列出 20 ms（Windows，release，量一次）。旧 Core 没有这个调用，就不显示刻度。
- 停靠区开着 Worker 时跳到没读过的消息，或主对话没读到末尾、正在运行时按「回到最新」，先退回 Worker 列表再跳。
- 视图只说已知的事：读回到同一轮两份计划之间、后一份还没读到时，计划卡暂时不显示，不拿旧的顶替（I52）。事件校验移到 `net/shapes.ts`，按协议类型写，少一个字段 `nsh check` 就报错。
- WSL：`net/` 与 `flow/` 全部、App、behind、jump 都过；变异最后两批 15 种全部抓到。
- 已知限制：跳到很早以前后，其后的事件会一路读进内存，直到按「回到最新」；刻度对读屏隐藏，也不能用键盘操作，同样的消息在对话流里都走得到。
- 未验证：连真 Core 的整条路；macOS 与 Linux 真窗口。
- `[!]` 原因：第 3 轮剩 2 条，其后已修、逐条实跑，未再审。

### 120. 对话区与动效（T226、T228，随本条提交）

- 连着两次以上的工具调用合成一行摘要（各类几次、几次失败），点开逐条列出；正在跑的、用户点开过的单独在下面；子 agent 的调用收在发起它的那次调用下，失败计入父行（A119）。开合按调用记，滚远裁掉再读回仍在。
- 每轮用时、运行计时、回答的复制键与时刻；离开末尾时的「回到最新」键；选中回答里的字可引用到草稿；提问结束后逐题留下题目原文与答案。
- 动效：气泡与新行进场，收起时下面的行平滑上移，菜单从按钮处长出（A54 放宽的三处）。
- 裁剪按屏留（视口上方至少 3 屏），一个调用和它名下的调用不拆开；停着不动时读页与裁剪会停下来，修前打开一个线程就读 107 页、裁 107 次。
- 「重新生成」做过又去掉（A121）。
- 每事件用时（WSL，release，中位数）：200 条 1.15 ms、4,000 条 1.21 ms、10 万条 1.41 ms，前一版 0.98、1.20、1.16；全是工具调用的长线程 2.67 ms，有子 agent 4.01 ms，优化另行提交。
- Windows 真窗口（夹具，深浅色）看过操作行、引用键、合并行开合、刻度、回到最新键。
- 未验证：进场动效（截图只见终点）；App 里引用的整条接线没有自动测试；macOS 真窗口只看过布局；手机真机与模拟器。
- 审查 3 轮：第 1 轮 5 条、第 2 轮 6 条都已修，第 3 轮 PASS。

### 121. 新会话的输入框居中，侧栏「需要处理」的箭头（T231，随本条提交）

- 桌面新会话的输入卡片连同状态行放在主栏正中：上方空间只由主栏高度算出，与写过什么、从哪个会话回来无关；写长了往下长，到底才往上推。主栏高不足 520、首启引导时贴底，手机不变。不加动画与标语。
- 状态行折进卡片时，整组比正中高 16 点，不为它再加判断。
- 打开着的会话排在「需要处理」第 4 个以后时全部列出，原来的箭头仍能点却没反应，还会改掉存着的开合；现在这时没有箭头、不能点，选到别的会话后恢复。
- 性质测试：随机打字、清空、列表、窗口高、侧栏、对话宽度、去有长草稿的会话再回来、报错，上沿只由主栏高度决定。变异 4 处都抓到。
- macOS 真窗口：深浅色 × 1440×900、900×900，另有 540 高，都走到底；上一次的截图实为 1200×800，已重走。
- WSL 前端全量（与 Core 那批合在一起）：1236 条，1234 过、0 失败、2 跳过；`nsh check` 无错。
- 审查 2 轮：第 1 轮 3 条（位置偏 16、60、12 点）已修，第 2 轮 PASS。
- 未验证：Windows、Linux 真窗口；附件加上后把卡片撑高的情形。

### 122. agent 提问、中途插话与轮次列表的 Core（T229 a、b，T230，随本条提交） — `[!]`

- 提问：agent 用 ACP 表单问用户（单选、多选、自填、多题），所有权限模式都弹出；10 分钟不答按「跳过」回给它；追问与没人看着的自动化运行立即跳过，Worker 不声明这项能力。标了保密的整道题，答案不进线程、广播、`session.json` 与日志。
- 中途插话：声明 `_session/steering` 的 agent 收下后，消息并入正在跑的一轮，不停掉命令；没收下的留在队列。等答复期间那条不能改，也不会被下一轮取走；重启按消息编号补写，不重不漏。
- `thread.turns` 列出全部用户消息的编号、时刻与首行，供轮次刻度用。协议只加可选字段。
- 真 agent（第 1 轮审查前的版本）：Claude Code（macOS）与 Codex（Windows）各跑通提问与插话；改完审查意见后还没有再跑。
- 端到端（真 Core、桩 agent、真界面代码）：提问的单选、多选、自填、跳过、必答与停止，插话被收下与不被收下。插话那条循环 396 次失败 2 次，都是磁盘落盘卡住：一次是测试只等 5 秒，已放宽；一次是 Core 落盘时整体不应答（V180）。
- WSL Core 全量：93 组，748 条过、1 条失败、14 条忽略，clippy 无错（修最后 1 条之前的版本，之后只改了 `goal.rs` 与两处测试）。唯一失败的是 `packaging` 里检查「启动 Tailscale 助手不弹黑窗口」的那条：T221 给测试加的替身也调用 `spawn_async`，它找错了位置，产品没错；已改准，改坏产品能抓到。
- 本条提交的确切内容（与居中输入框合在一起）在 WSL 上：前端 1236 条，1234 过、0 失败、2 跳过；clippy 无错；单元测试、session 系列、插话、权限、追问、协议、打包与端到端共 26 组，579 条过、0 失败、7 条忽略。
- 变异：第 3 轮 10 处、最后一条 1 处，全部抓到。
- 已知限制：V176（agent 自己复述保密答案）、V178（三种少见的重发）、V179（断电后换回旧版 Core）、V180。
- macOS：`7b334332` 上跑完 76 组后中断，701 条过、1 条失败（导出的源码含 NUL 转义，B763，`5ef65568` 已修）；其余各组与 `release_props`、`packaging` 在 `5ef65568` 上补跑，20 组 62 条全过，clippy 无错。
- 未验证：Windows 上的 Core 全量；真 agent 的复跑。
- `[!]` 原因：第 3 轮剩 1 条（先关闭再替换 Goal，旧消息当成新 Goal 的首条发出），其后已修、逐条实跑，未再审。

### 123. 导出会话为 Markdown（T226，随本条提交） — `[!]`

- 桌面端从会话右键菜单或命令面板导出主线程；内容见 PRD「导出会话」。另开一条连接逐页读，不影响正看着的对话；读到开始时的末尾为止，会话一直在跑也能导完。
- 写盘在 `ely-app` 的 `export_file.rs`：先写同一文件夹里的 `.part`，成功才换名；只读的文件不覆盖，Mac 与 Linux 上沿用原文件的权限。断线、换登录、写盘失败或退出应用时删掉 `.part`。
- 一段正文没闭合的代码围栏或 HTML 会补一行结尾，免得后面的标题被吞；由 CommonMark 解析器（`markdown` 1.0.0，原本就在依赖树里）判断。原生测试穷举 26 种行、任意三行的组合。
- WSL：导出三份测试与原生 7 条全过；Mac：原生模块编译，7 条过；真 Core 端到端（Windows）：逐段核对导出的文件。变异最后一批 5 种全部抓到。
- WSL，本条提交的确切代码：前端全量 1255 条，1246 过、7 失败、2 跳过；7 条的原文是「5 秒没画出来」或被打断（当时机器满载），逐份单独重跑全过。`nsh check`、clippy 无错，真 Core 端到端与打包检查 14 条全过。
- 已知限制：单段正文特别长时判断慢，1 MB 约 11–15 秒，在后台线程上；应用被强行结束，或退出时那一次写盘、删文件超过 200 ms，`.part` 会留下。
- 未验证：真窗口与系统保存框；`App.tsx` 里退出事件接到中止的那一行没有测试。
- `[!]` 原因：第 3 轮剩 2 条（解析长正文时退出留下 `.part`，正文含内部标记时漏补），其后已修、逐条实跑，未再审。

### 124. 重连时不再重发斜杠命令表（T229 f，随本条提交）

- 每次重连，每个会话的斜杠命令表原来都整份重发。现在前端在 `sessions.list` 里带 `lean`，会话只带命令表的名字，打开 `/` 菜单的来源会话要用时才由 `session.commands` 取，同名的表只取一次，没有会话再用到就放掉。
- 连真 Core 量的列表：100 个会话 3.99 MB → 33 KB，1,000 个 39.9 MB → 328 KB；一次会话更新的推送 40 KB → 370 字节。1,000 个会话列完的用时约 11.7 秒 → 0.4 秒，只在忙的本机量过一次。
- 新旧混用：旧应用不带 `lean`，照旧收到整份；新应用连旧 Core，用会话自带的命令。
- 审查三轮：第 1 轮 3 条、第 2 轮 1 条都已修，第 3 轮通过。
- WSL（与每轮用量合成的树，机器满载）：`nsh check`、clippy 无错。前端全量 1274 条，1265 过、7 失败、2 跳过；失败的 7 份逐份单独重跑全过。Core 全量 95 组，752 过、3 失败：`config_steps` 与 `session` 各一条超时，`tailscale` 一条是测试自己没来得及回话；同一棵树在 Mac 上，这三份各跑 3 遍全过。
- Mac：Core 全量见 126 条。Windows：Core 与前端都没有跑。
- 未验证：真的 Cloudflare hub 与 Tailscale、手机真机。

### 125. 发布 0.1.9（T233）

- 标签 `v0.1.9`（6e1792e5）。macOS 与 iOS 由流水线在签名机上打，Windows 与 Android 在本机打，Linux 在 WSL 打；清单由只签清单的流水线（`packaged`）签，上传 APK 后重签一次。
- 发布页有五个平台中 iOS 以外的全部安装包；从应用查更新的地址下载 `latest.json`：版本 0.1.9，Windows 与 macOS 的 sha256 与发布页一致，Android 链接能下载。TestFlight 的 0.1.9 构建状态为 VALID。
- Windows：打包用的源码与标签的 853 个文件逐个相同，自带的 Core 是 0.1.9；没有启动过这个包。Android：签名证书与 0.1.8 相同，处理器同为 arm64-v8a 与 armeabi-v7a；没有在手机上装过。Linux：AppImage 隔离启动成功，deb 只拆开核对过。
- macOS：签名、公证、隔离启动通过；用同一个更新器库从 0.1.8 更新到 0.1.9，签名、版本、Core 的替换与旧会话都对。应用里的两次点击与它自己的重启没有走到。
- 0.1.8 启动时不查更新，要打开「设置 → 通用」才会看到新版；启动时查一次从 0.1.9 起才有。

### 126. 每轮用量的明细（T229 e，随本条提交） — `[!]`

- agent 每轮报的 token 明细随轮末用量事件记下：合计、输入、输出、思考、缓存读、缓存写，后三项 agent 没报就不记。思考是输出的一部分，用本机 143 轮真实记录核对过。旧线程只有合计，照旧读。
- 点开对话里的「用时」一行看明细；只有合计的不能点。只在有「用时」行的一轮出现，即用过工具、不短于 1 秒的。
- 每个事件的用时（Mac 无头，与 0.1.9 交替各 10 遍，7 档）：中位最多差 0.026 毫秒，范围重叠，分辨不出；同机有别的任务，小于一成的变化看不出。
- WSL，本条提交的确切代码：前端全量 1276 条，1274 过、0 失败、2 跳过；`nsh check`、clippy 无错；单元、协议、session、session_swarm、打包与源码规则共 8 组，441 条过、0 失败、6 忽略。macOS：`9478f59a` 上 Core 全量 95 组，748 过、0 失败、16 忽略，clippy 无错（连同 124 条的重连减负）。Windows 上没有跑这一版的 Core。
- Mac 真窗口：深浅色各看过一次，六项都在；查出并修了一处点开只有空行的错。看的是第 2 轮之前的版本，之后显示部分没改。
- `[!]` 原因：第 3 轮剩 2 条低（隐藏时到的用量漏记、没有轮号时多留一条缓存），其后已修、实跑，未再审。

### 127. 自动接着跑、本会话允许、闲置退出与 Worker 状态（T229 c、d，随本条提交） — `[!]`

- 额度用完：不开 Goal 的会话也等到恢复时刻，把这一轮重发一次，最长等 24 小时；对话里写「额度已用完，多久后继续」。
- 重启：中断不超过 2 小时的一轮自动续，同一轮连续至多 2 次；中断时刻只记一次，时钟不可信、没有轮号或消息只写进一部分时不续。消息存了盘而对话里没有的，放回队列等用户。性质测试随机组合断电、停止、调时钟、发消息、额度与 Goal，160 组。
- 本会话允许：放行名单，见 PRD「权限」。前两版按「列出危险的、其余放行」写，复核两轮都有绕过，才换成名单；72 条反例在旧版上会放过，现在都问。名单版最后一轮复核又找出 7 处写法，在真的 find、git、sort、PowerShell 与 cmd 上核对过（wget 与 npm 两处没有），其后已修、实跑，未再复核。
- 闲置 30 分钟：进程退出，下一条消息续接，命令与用量留着；续接 5 分钟没有应答时这一轮失败，可再试。Worker 同样。
- 真 agent（临时目录，30 分钟改成 20 秒）：Claude Code 2.1.357 与 codex-acp 各走通提问、插话、本会话允许、闲置后续接；10 步各问 6 次，允许过的不再问，`git rm` 每次都问。Codex 的提问仍时有时无。
- WSL（叠在 9478f59a 上）：前端全量 1283 条，1281 过、0 失败、2 跳过；`nsh check`、clippy 无错。Core 全量 99 组，787 过、1 失败、16 忽略；失败的是源码规则 I72，新测试有两处清理吞了错误，已改，重跑过。之后只改了 `cover.rs`：最终代码上 acp 单元 55 条、`session_allow`、`session_permit`、源码与打包规则、clippy 都过。
- macOS：Core 全量 99 组，781 过、0 失败、16 忽略，clippy 无错（`cover.rs` 最后的改动之前的版本；最后的版本在那里跑过 acp 单元与两组集成）。Windows：没有跑全量，session 系列与 acp 单元过。
- 已知限制：V182、V183、V184。「询问」档不切换 agent 自己的模式，agent 默认自动批准时一次都不问（原有行为，用户 2026-12-25 定为不改）。
- Mac 真窗口连真 Core（小 ACP 程序作 agent）：深浅色 × 中英文 × 1440、900、390 共 12 种，审批、额度等待、Worker 状态与每轮用量都对，分钟变化不跳动。查出一处：390 宽、允许的程序很多时「拒绝」整行看不到；「本会话始终允许」改排在最后（各平台相同），测试在旧次序上失败。改后的次序没有再看真窗口。
- 未验证：真断电；真额度用完；手机真机。
- `[!]` 原因：自动续第 3 轮剩 6 条，4 条其后已修、实跑，未再审；2 条记为已知限制。

### 128. 发布 0.1.10（T234）

- 标签 `v0.1.10`（d79af1ef）。打法同 125 条：macOS 与 iOS 由流水线打，Windows、Android 在本机，Linux 在 WSL；上传 APK 后重签一次清单。
- 从应用查更新的地址下载 `latest.json`：版本 0.1.10，Windows 与 macOS 的 sha256 与发布页一致，含 Android 链接。TestFlight 的构建状态为 VALID。
- 发布内容在 Mac 上：打包、发布与源码规则 24 条全过。版本比较都按数字，0.1.10 新于 0.1.9。
- Windows 与 Android：打包源码与标签相同（更新说明与文档除外），自带 Core 或包内版本是 0.1.10，APK 签名证书与 0.1.9 相同；都没有启动过。Linux：自带 Core 是 0.1.10，没有启动过界面。
- macOS：签名、公证、隔离启动通过；0.1.9 建的会话读全、能续发，旧记录逐字节没变。
- 未验证：应用内从 0.1.9 更新；手机真机；这一版在 Windows 上的 Core 全量。

### 129. iOS 多行输入框的行距与占位字（B765、B766，T236）

- 根因：NSH 0.10.1 的 iOS 多行输入框不看行高，只按字体自报的上沿、下沿与行间距排。B761 清零行间距后，行距从 32 变成 16，设定是 24；占位字的标签只有 16 点高，g、j、p 的下沿被切，这一条清零前就有。
- 修法：iOS 注册 IBM Plex Sans SC 时，上沿与下沿各加 0.25 个字高，合计 1.5。分发的字体文件不改，macOS 加的是 0。
- iOS 模拟器实测（字号 16、行高 24）：多行输入的行距 24，占位字完整，三个字重与中英文相同；单行框与设了行高的文字不变，多行框里的字下移约 4 点。macOS 真窗口前后逐像素相同。
- 发布流水线加了 `iphone` 开关：用 main 的代码、标签的版本号只打 iPhone。0.1.10 构建 2（提交 8fef38e6）在 TestFlight 上为 VALID；桌面包与更新清单没有动。
- 没有送审。守护测试只查字体数值，画面靠模拟器对照。未验证：iOS 真机、用键盘逐字输入、等宽字体的多行框。

### 130. App Store 送审（T237、B767）

- 2026-12-25 送审 0.1.10 构建 3（提交 5c960a6f），状态 WAITING_FOR_REVIEW，过审后自动上架。免费，175 个地区，开发工具与效率两类，年龄分级各项为无。
- 文案中英两套，截图 iPhone 与 iPad 中英各 5 张；隐私政策与支持页在仓库。App 隐私问卷申报电子邮件地址、设备 ID、其他诊断数据，都由内嵌的 Tailscale 库或登录产生。`tsnet` 源码确认它会上传诊断日志。
- B767：地址框的首字母被键盘大写成 `Https://` 后被拒。性质测试在旧代码上失败，改后通过；前端全量 1293 条，1291 过、0 失败、2 跳过。iPhone 模拟器上逐键点屏幕键盘：不再自动大写，`Http://` 也能连上，消息框照旧大写。
- iPad 模拟器横竖屏走通连接、会话、审批、改动与设置目录，没有崩溃。
- 审核附有 58 秒演示视频，片头写明是模拟器与脚本 agent。
- 未验证：真机键盘、iPad 上的 Tailscale 登录、分屏与小窗口。
