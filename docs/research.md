# 竞品核心对比与 Ely 缺陷（2026-12-17）

对象：noop（huacnlee/noop @4f01099）、Cindy、Lody（LodyAI/Lody @d9a245e）、Mira（原 Mirasim，闭源，只看 mira.pro 公开文档）、Orca、T3 Code。证据路径相对各自仓库；Ely 路径相对本仓库 @c23355f。

判定：**做** = 进 0.1.3；**缓** = 记录不做，写明理由；**设计如此** = PRD 明文要求，不算缺陷。原则：删掉它会坏掉什么，坏不了就不做。

## 一、做

| # | 缺陷 | 竞品做法（证据） | Ely 现状（证据） |
|---|------|------------------|------------------|
| 1 | 没有定时任务 | 六家都有。T3 间隔 ≥ 60 s、HH:MM+星期、一次（`packages/contracts/src/scheduledTask.ts:26-75`），agent 经 MCP `schedule_task` 创建（`apps/server/src/mcp/toolkits/orchestrator/tools.ts:178-189`）；Cindy cron+时区与夏令时规则（`packages/maker-scheduler/src/engine/cron.ts:187-243`），预检命令 exit 2 跳过（`apps/desktop/src/main/scheduler-host/pre-run-hook.ts:543-561`），只在桌面应用运行时触发（`apps/desktop/help-knowledge/scheduler.md:32`）；noop 错过补一次、上次在跑就跳过（`src/cli.ts:76-110,159-180`）；Lody agent 只能提议，人点确认（`apps/cli/src/mcp/schedule-tools.ts:111-140`） | `core/src/` 无调度代码 |
| 2 | 不经 ACP 传 MCP 服务器 | T3、Lody、Cindy 在 `session/new`/`load` 传 `mcpServers`，http/sse 按 `mcpCapabilities` 过滤（T3 `packages/provider-acp/src/server/AcpSessionRuntime.ts:2417-2435`；Cindy `packages/maker-core/src/agents/acp/session.ts:569-589`）；T3、Lody 另给 agent 一个自带 MCP 服务器；noop 缺变量的机器上不传该服务器（`src/runner.ts:296-312`）；Cindy 用户不能加 stdio，也没有状态（`McpServersSection.tsx:42-91`） | `NewSessionRequest::new(cwd)` 不带服务器（`core/src/acp/client/session.rs:15,28,40`），10 个 CLI 各配各的 |
| 3 | 没有技能 | Orca 扫约 20 种 agent 的 SKILL.md 目录（`src/main/skills/discovery/skill-discovery-sources.ts:113-133`）；Cindy 把 SKILL.md 正文作为 `<skill>` 块发给 ACP agent（`packages/maker-core/src/agents/acp/skill-invocation.ts:80-98`）；Lody 用 `$` 调技能 | 无 |
| 4 | `@` 找不全、只能在末尾、丢位置 | T3 光标处触发（`apps/web/src/composer-logic.ts:285`）、服务端索引打分（`WorkspaceSearchIndex.ts:64,956-968`）；Cindy 边遍历边过滤，上限计匹配数（`palette-scanner.ts:17,318-326`），文件名前缀 > 文件名子串 > 模糊名 > 模糊路径（`atResourceService.ts:466-486`），可选文件夹 | 只在全文末尾触发（`app/src/composer/Suggest.tsx:16`）；`files.find` 无查询、最多 5000（`core/src/files/tree.rs:86-92`）；前端子串过滤不排序（`Suggest.tsx:37-39`）；无文件夹；选中后删掉 `@词` 另加附件（`app/src/composer/Composer.tsx:501-502`） |
| 5 | `/` 新会话为空、不显示参数提示、无技能 | T3 未建会话前按目录缓存命令与技能（`packages/contracts/src/server.ts:152-160`）；Cindy 技能与 agent 命令合并（`apps/desktop/src/renderer/lib/slashCommands.ts:222-267`） | 草稿传空列表（`app/src/App.tsx:695`），空列表不显示菜单（`Composer.tsx:491`）；`Command.hint` 不显示（`Suggest.tsx:71`） |
| 6 | 额度用尽一夜卡死；重试可能重复副作用 | Cindy 额度用尽等到重置 +60 s、续跑消息提示勿重复外部副作用（`usageLimitAutoResume.ts:7-11`、`packages/maker-shared/src/syntheticTrigger.ts:45-62`）；noop 解析重置时刻（`src/accounts.ts:356-381`）；Lody 等重置后续跑 | 60/300/900 s 后卡住（`core/src/session/goal.rs:26-27`）；错误只有一个 `Agent` 类（`core/src/protocol/error.rs:130-148`）；重试原样重发（`goal.rs:376-380`）；失败后队列照发（`goal.rs:283-311`）；等待不落盘，重启即丢（TASKS T22③） |
| 7 | 没有键盘发送 | 各家 Enter 发送 | 输入框多行、没有 `submitBehavior`，只能点发送键（`Composer.tsx:785-797`）；用户要求可选 Enter 或 Ctrl+Enter |
| 8 | 草稿只在内存 | Cindy 按会话落盘（`composerDraftPersistence.ts:11-14`） | `Composer.tsx:70`；更新安装会重启（`app/src/net/update.ts:119`） |
| 9 | 丢弃 ACP 用量里的 `cost` | Cindy 存每会话 token 与花费 | `core/src/acp/event.rs:149`；PRD「不做」第三条要求先补齐 ACP 已在发的数据 |

## 二、缓做

| 项 | 竞品 | 理由 |
|----|------|------|
| worktree 与同目录并行 | Lody、Cindy、noop、Mira、T3 | PRD「不做」第一条定在第二阶段；自动化改为等文件夹空闲 |
| `auto` 拦截破坏性命令 | noop 硬闸门（`src/gates.ts:1-45`）、Cindy Auto-review | 改变你定义的 `auto`（自动批准）；没有手机推送时无人值守会卡在审批；不发权限请求就执行的 agent 绕得过去 |
| 手机推送、webhook | T3、Orca、Lody、noop、Cindy | PRD「不做」：手机推送不做 |
| 运行中插话 | Lody、Mira、T3（agy） | ACP 没有通用中途注入 |
| 等 CI（`ely until`） | noop、Lody | 新的等待语义，先看自动化能否覆盖 |
| 用量与费用报表 | Mira、Lody、T3、Cindy | 先记录 `cost`（一 #9），报表等有数据再做 |
| 会话内容搜索、导入 Claude/Codex 历史、`@会话`、长粘贴转文件、↑ 回填 | T3、Lody、Cindy | 非核心缺陷 |
| 中途换 agent、额度用尽换 agent、不能续接的 agent 用转录接力 | Cindy、T3 | 实测的 4 个 agent 都能续接（`core/support.json`） |
| 表单征询（AskUserQuestion） | Lody | 依赖 ACP 不稳定特性 |

## 三、设计如此

- 运行中的呼吸点与文字微光一直动：PRD「动效」与验收 35 要求。
- Worker 的回复不插入主会话、主 agent 用 `ely wait` 取：PRD 工作流「ely ask」与验收 13 要求。

## 四、取自别人、又比别人多走一步

- 自动化在前端关闭时也跑：Core 随登录启动（`core/src/autostart.rs`）。Cindy 只在桌面应用运行时触发。
- 主 agent 用 Ely 自带的 MCP 工具直接建自动化（`ely mcp`，stdio 是 ACP 要求每个 agent 都支持的方式），10 个 agent 同一套工具。
- 一份 MCP 配置给 10 个 agent，含 stdio，可逐个检查（握手并列工具）。
- 技能放 `.agents/skills`，10 个 agent 都能用：用户从 `/` 选，主 agent 经 `use_skill` 自取。
