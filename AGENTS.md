# AGENTS.md

开工前读这份。这里只写不看就容易做错的事；细节在代码与模块头注释里。产品规则见 `PRD.md`，任务见 `TASKS.md`，不变量与修过的 bug 见 `docs/invariants.md`，验收记录见 `docs/acceptance.md`。A##、T##、I##、B##、V## 分别是假设、任务、不变量、bug、疑似违反的编号，前两种在 `TASKS.md`，后三种在 `docs/invariants.md`；`TASKS.md` 里没有的编号在 git 历史（提交 9a595aa 的 `docs/tasks-history.md`）。

## 目录

- `core/`：Rust，每台机器上常驻的 Ely Core，二进制 `ely`。`src/` 下：
  - `acp/` 与 agent 说 ACP：连接与会话路由、事件映射、只读权限规则；`agents.rs`、`agents_cache/` agent 声明、扫描与模型目录；`check.rs` 自检。
  - `session/` 会话、轮次、队列、Goal、Swarm、追问、回退；`store.rs` 线程文件；`checkpoint.rs` 每轮检查点；`files/`、`git.rs` 会话目录的只读视图与 git 区。
  - `automations/`、`mcp/`、`skills.rs`、`workflow.rs` 四种配置；`server/` 回环 HTTP、协议分发与自动化调度；`protocol/` 协议类型；`remote.rs`、`link/` 远程接入与一键部署。
- `app/`：NSH 应用（TSX），一套代码出五个平台。`src/` 下按界面分目录，`net/` 是 Core 客户端，`ui/` 是组件入口、尺寸与动效，`protocol/` 是生成的类型；`ext/ely-app` 是应用自己的原生扩展（拉起与替换 Core、主题色卡、字体），`ext/ely-tailscale` 是手机端内嵌的 Tailscale。
- `tailnet/`：Go，随 Core 分发的 Tailscale 助手 `ely-tailnet`。
- `hub-cloudflare/`：TypeScript Worker，自包含；四个源文件、`wrangler.jsonc` 与 `package.json` 编进 Core，供一键部署。
- `packaging/`、`.github/workflows/release.yml`：安装包与发布。`scripts/`：远程执行、手机端 Tailscale 构建、不变量核对、README 插图（`readme_art.py` 生成 `.github/assets/*.svg`，不手改；要 fontTools）。
- `README.md` 与 `README.zh-CN.md` 同改；截图用假数据，机器名、用户名与路径不用真的。

## Core 的约定

- `store::Thread` 是线程文件唯一的写者，只追加，每行 ≤ 1 MiB。一批事件里有用户消息或一轮结束的状态时才落盘（fsync），其余不逐条落盘。
- 数据目录（`~/.config/ely`）里整份改写的文件只经 `home::write_file`：原子、落盘、只有当前用户可读。
- `session.json` 是会话是否存在的唯一凭据：建会话最后写它，删会话最先删它。
- 同一文件夹同时只跑一个会话；回退与 git 写操作还要避开包含它和被它包含的文件夹。
- 只有主 agent 能改文件。Worker 与追问只读，不交给它们 MCP 服务器。追问副本报的模型或强度与主会话不同时先设回，设不成则这次追问失败。agent 的提问（`acp/form.rs`）只给主会话，保密的答案不进线程与日志。
- Core 自动跑的 git 经 `files/git.rs`，不执行仓库与子模块自己配置的命令，也不跑 hooks（新加的 git 调用别绕开 `guard`）；用户点的提交与推送走 `run_user`，照常跑 hooks 与签名。
- Core 起进程只经 `start.rs` 的入口（macOS 上一次只起一个，否则 agent 会继承别人的管道，Core 一直等它退出）；锁内不等待。直接 `spawn` 会被 clippy 拦下，流水线不跑 clippy，提交前在本地跑。
- 远程连接（hub、tailnet）不能做的调用只在 `server/call.rs` 一处拒绝，前端只看 `configurable`。
- `ely ask` 与 `ely tasks` 带 `ELY_SESSION`，Core 只认该会话；没有时才取最近的上级文件夹。
- 切到计划或完全访问模式前，先把 agent 原来的模式写进 `Run.away`；写不下这一轮就失败。
- `/api/quit` 在有轮次、Worker、追问（在途或排队）、没存好的首轮标题、回退、删除或 git 操作时回 409；加新的后台工作要计进 `close_if_idle`。
- 启动时每条线程只从末尾读到最后一轮（`session/load.rs`）。读不出的会话跳过、文件不动，经 hello 的 `skipped` 与 `skipped_more` 告诉前端。
- 坏的 `link.json` 不拦启动：停用、留在原处，由 `link.get` 报原因。
- MCP 的密钥（字面值与 `${名}` 展开的值）不能出现在回复、错误与日志里；检查通过时的工具名照原样显示。
- 协议 `VERSION` 是 4，新旧应用与 Core 会混用：只加可选字段，不改已有字段的含义。旧版本写下的文件也要读得进来。
- agent 是否能做某事看能力（`Caps`），不看 agent 名；只有技能目录与内置 agent 的声明按 id 判定。
- 探测进程（`--version`）没得到版本或被取消时整棵进程树结束；Unix 上自行脱离进程组的后代除外。

## 前端的约定

- 组件只从 `ui/kit.ts` 引，至多 20 个；尺寸取 `ui/tokens.ts`，动效取 `ui/motion.ts`（淡入、≤ 8 px 位移与 0.98–1 缩放，三处例外见 A54），触感控件取 `settings/controls.tsx`。返回键用 `session/BackKey.tsx`，拖动调宽用 `chrome/Grip.tsx`。
- 每个画面至多一个强调色实心键（A104）。等宽字体只给代码、路径与快捷键。字重只有 400、500、700，等宽只有 400（A102）。不加副标题与解释文字。
- 桌面与手机同改；手机没有悬停（A106），宽 320 也要放得下。
- `ThreadView` 的事件数组原地增长，不能把它的引用当快照。对话流只留视口以上约 200 行，往上滚再读回（A111）。运行中的线程一直有新事件，不要等它「补齐」，用 `Core.arrived`。
- 草稿只经 `composer/state.ts` 的 `setDraft` 改；模型名只经 `composer/model.ts` 的 `modelName` 显示，id 只进读屏标签。
- 发送键与命令不共用按键，改动经 `commands/shortcuts.ts`。
- 手机端读目录时只有 401 算设备被吊销，其余照常重试。
- 桌面与 Android 启动即查一次更新；Linux 经本机 Core 查，iOS 没有更新卡片。
- 文案在 `app/locales/*.yml`，中英两套，经 `t()` 取。

## 构建与测试

- Rust 只用 huacnlee cargo（`cargo -V` 含 `huacnlee/cargo`）。NSH 用钉住的版本：`bash packaging/nsh.sh` 装进 `.tmp/nsh`，不用全局的。`nsh-core` 须与组件库同版本，两份会编译失败。
- Core：在 `core/` 下 `cargo test`、`cargo clippy`。它同时重新生成 `app/src/protocol/` 与 `hub-cloudflare/test/corpus.json`，两处都入库，改协议后一并提交。
- 前端：在 `app/` 下 `nsh check`、`nsh test .`（一次只收一个路径）；真窗口加 `--target windows|macos|linux|ios|android`。`src/.e2e/` 多数由 `core/tests/acceptance*.rs` 起隔离的 Core 来跑，单独跑会被守卫拒绝，免得动到日常用的 Core。
- tailnet：`go vet ./...`、`go test ./...`。hub：`npm run check`、`npm test`；CPU 占满时 wrangler 起不来、模拟日超时，要在空闲的机器上跑。
- 修 bug 先写会失败的测试；属性测试放 `props.rs` 或 `*.props.test.ts(x)`。改了测试名或不变量后跑 `python -B scripts/invariants.py`。
- 测试的临时目录只用 `common::workdir`（在 `.tmp/` 下）。桩 agent 是 `core/tests/stub/agent/`，参数看它的 `main.rs`。
- 真实 agent 的检查在 `core/examples/`；内置 agent 的自检结果 `core/support.json` 由 `check_probe` 生成，不手改。

## 发布

推 `v*` 标签触发流水线：macOS、Windows、Linux 与 iOS（TestFlight）。桌面任务建发布时带 `--latest=false`，`manifest` 任务签好并上传 `latest.json` 后才标为 latest，应用只从 latest 查更新。`manifest` 在 Mac 签名机上跑；Windows 或 Linux 的 runner 离线时，在本机与 WSL 用 `packaging/` 的脚本打好包，经 `publish.sh assets` 上传，再手动触发流水线并勾 `packaged`，它只签清单。只给 iPhone 换包时，在 main 上手动触发并勾 `iphone`，`tag` 填现有版本：用 main 的代码出下一个构建号传 TestFlight，发布页与清单不动。已带清单的版本，重跑不会替换桌面附件，要换包就出新版本（A112）。Android 的 APK 在本机打包上传，之后重跑 `manifest`。更新说明在 `packaging/notes/`。App Store 的文案在 `packaging/ios/metadata/`（`asc metadata push` 的格式），审核备注在旁边的 `review-notes.txt`，App 隐私问卷的答案在 `privacy.json`（API 密钥填不了，要 `asc web auth login`，asc 须 7 以上）；隐私政策与支持页是根目录的 `PRIVACY*.md`、`SUPPORT*.md`，手机端存什么、发给谁有变时同改，并重填 App 隐私问卷。改了 `app/ext/ely-tailscale/go/` 后，打包时会重建手机端的 Tailscale 库（`package.ps1` 只报错提示）。签名密钥只在 runner 与 GitHub secrets，不入库、不打印。

## 规则

- 任务清单 `TASKS.md` 自上而下，不跳项；技术栈或约定变了同步这份文件。
- 用户可见文案由 writer 提供，原样写入。
- 手写文件 ≤ 1000 行（工具生成的不计）；注释 ≤ 1 行；无 dead code；错误不吞，关键路径留日志。
- 只在本仓库目录内创建、修改、删除文件；仓库外只读；临时文件放 `.tmp/`（不入库），用完删。`.tmp/` 是几个 agent 共用的：各用带自己标记的新目录，只删自己建的，删前先列内容。

## 机器

- 本机 Windows（RaidenMei）：windows target、Android 模拟器。本机 USB 上接着别的项目在用的真机：不启动、不重启任何 adb 服务，换端口也不行（会把手机从日常的 5037 上抢走），也不跑会拉起 adb 的 android target，除非用户点名。
- Mac：`python scripts/remote.py mac exec "<命令>"`，macos 与 iOS 模拟器。
- Omarchy：`python scripts/remote.py omarchy exec "<命令>"`，linux。
- Omarchy 连不上时，Linux 的测试在本机 WSL 的 `Ubuntu-26.04` 上跑（cargo 已是 huacnlee 版）：放在那边自己的目录里，另需 node 与 `jq`。
- 网关主机、用户、端口与密码取自环境变量 `ELY_REMOTE_HOST`、`ELY_REMOTE_USER`、`ELY_REMOTE_PORT_MAC`、`ELY_REMOTE_PORT_OMARCHY`、`ELY_REMOTE_PASS`，不入库。
