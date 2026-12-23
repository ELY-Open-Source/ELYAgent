# UI 对比：T3 Code、Cindy、Orca、Lody 与 Ely

2026-12-15。T3 Code、Cindy、Orca 的事实取自用户修改意见；Lody 取自开源仓库 `LodyAI/Lody` 源码（`gh api` 只读）。路径相对 Lody 仓库根。

## 通道

| 项 | T3 Code / Cindy | Orca | Lody | Ely |
| --- | --- | --- | --- | --- |
| 主通道 | Claude 用 Agent SDK，Codex 用 app-server，Pi 用 RPC；ACP 接长尾 | 渲染聊天混合 | ACP 连接机器与 agent | 全部 ACP（暂时保留） |
| 能力表 | 每个适配器声明可分叉/回退/插话/计划模式，界面据此显隐 | — | — | `ely check` 6 项 → `AgentInfo.caps`（T68） |

## 时间线

| 项 | Lody | T3 Code | Ely 现状 | Ely 目标 |
| --- | --- | --- | --- | --- |
| 行类型 | text、thought、tool_call、image、file、plan、subagent_task、system_notice、agent 切换分隔线、错误横幅（`packages/components/src/components/ai-gui/view.tsx`） | 18 种 | 4 种 | 加思考、计划、改动、状态、错误（T78–T80）；审批卡在输入区（T82） |
| 工具分组 | 相邻 thought 与工具并成 activity group，标题按类计数「Ran 3 commands · Read 2 files」；一轮结束整段折成「Worked for 12s」，运行中「Working」（`assistant-turn-render-blocks.ts`） | 「工作了 3 分钟」带编辑数和失败标记 | 每个调用一行，展开是原始 JSON | 每个调用一行，思考与文字直接显示，没有外层折叠（A109，用户 2026-12-23；此前一轮一个工作组，T78） |
| 最终回答 | 只露出最后一段连续正文；中断或无回答的轮保持展开 | 组外 | — | 同 Lody |
| 工具渲染 | 动词时态 Reading→Read；命令高亮 + 输出 + Exit N；diff 用 `@pierre/diffs`；搜索等宽原文（`tool-call-detail.tsx`） | 按类型 | diff 压成纯文本 | 命令、真 diff、搜索/读取（T79） |
| 运行指示 | `.agent-shimmer`：60% 宽渐变带 `translateX(-100%→167%)`，2.2 s linear，只动 transform，减弱动效关闭（`packages/components/src/style/index.css`） | — | 无 | 微光 + 呼吸点（T77） |

## 动效

| 项 | Lody | Ely 现状 | Ely 目标（A54） |
| --- | --- | --- | --- |
| 时长 | 120 / 180 / 320 ms（`packages/ui/src/tokens/scales.stylex.ts`） | 桌面形变与飞行：鼠标 280–373 ms，键盘 210–280 ms | 桌面 120–200 ms |
| 曲线 | (0.2,0,0,1) | (.32,.72,0,1) + 过冲 | (0.2,0,0,1)，无过冲 |
| 菜单/弹层 | 从下方 4 px、透明度 0 升起，180 ms，不缩放（`packages/ui/src/popup/surface.ts`） | 共享元素形变、标题飞行 | 淡入 + ≤ 8 px 位移 |
| 右侧面板 | 滑入 0.22 s | 浮动按钮形变成面板 | 停靠面板淡入（T85） |

## 布局

| 项 | Lody | T3 Code | Orca | Cindy | Ely 目标 |
| --- | --- | --- | --- | --- | --- |
| 侧栏 | Workspace / Updated / Status 三种组织；Status 模式 Pinned、Focus、Later、Settled；行尾一个标记，waiting > working > failed > unread | 置顶、活跃、工作中、稍后、已完结 | 按状态、仓库、PR 分组 | 任务/收件箱切换 | 保留文件夹分组，加「需要处理」置顶区（T86） |
| 右侧 | 停靠标签：Files、All Changes、PR、diff、Side Chat、浏览器、模拟器；无终端（`side-panel/registry.ts`） | diff、文件、终端、PR、子 agent、浏览器 | 文件、会话历史、源码管理、检查、端口 | 可拖拽分组 | 本轮改动、文件、Worker、追问（T85） |
| 输入区 | 权限模式按钮、附件 + 菜单、`/` `@`；排队消息内嵌面板（Steer、置顶、编辑、删除）；审批卡占输入框原位，1/3 切换与停止 | 4 档权限模式 | — | 6 档权限模式 | T82–T84 |
| 用量环 | 未找到 | 有 | — | 有 | T84 |

## 视觉 token（Lody，参考不照搬）

正文 14/20，工具行 13/18，控件高 28/32/36，圆角 5/8/10/14，间距 4/6/8/12/16/24/32，用户消息到回答 ≥ 32、轮间 ≥ 48；用户消息右对齐气泡，助手无气泡。Ely 保持正交工业风与 A11 桌面精致尺度。
