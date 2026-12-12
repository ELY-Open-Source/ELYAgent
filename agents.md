# agents.md

## 技术栈

- `core/`：Rust，Ely Core，二进制 `ely`。ACP 客户端用 `agent-client-protocol` crate，在 `core/src/acp/`：`client.rs` 一个 agent 进程一条连接（主会话与追问副本共用，按会话路由权限），`event.rs` 事件映射、配置项与错误类型，`permission.rs` 权限规则。`core/src/check.rs` 是 `ely check` 的 6 项自检，内置 agent 的结果随版本发布在 `core/support.json`（由 `core/examples/check_probe.rs` 实测生成），用户添加的 agent 在 `agents.update` 添加后由 Core 在 `<数据目录>/checks/` 下自动跑，结果存 `agents.json` 的 `checks`。`core/src/job.rs`（Windows）把 Core 与其 agent 进程放进强杀即回收的 Job Object，并让短命探测进程（`--version`）挂起启动、进自己的 Job 后再恢复，超时即整树结束；Unix 上探测进程自成进程组，超时、出错或被取消时整组 SIGKILL；正常退出后不杀组（避开进程组号复用），自行脱离的后代留下，与 Windows 不同。会话路由分加载、准备、就绪、丢失 Worker 模式四态，只有就绪会话接受 prompt。真实 agent 的端到端检查是 `core/examples/client_probe.rs`。`core/src/agents.rs` 是 agent 声明（内置 10 条与用户添加）、PATH 扫描与版本、模型列表（按配置项类别取）和 `agents.json` 里的启用状态（读入、保存与编辑调用用同一套校验，内置声明也过同样的字段规则）；真实 agent 的检查是 `core/examples/agents_probe.rs`。`core/src/store.rs` 是线程存储：每条线程一个只追加 JSONL 文件，`Thread` 是该文件唯一的写者（按规范路径和文件身份登记，Windows 与 macOS 上路径不分大小写），`append_all` 多条事件一次写入，`read` 按序号往后分页读，`read_before` 从文件末尾往前分页读，读写共用不跟随链接、不阻塞于 FIFO 的打开方式。`core/src/session/` 是会话（`mod.rs`）：`Sessions` 管 `~/.config/ely/sessions/<id>/` 下的会话（`session.json` 与主线程），建会话、发消息跑一轮、停止、删除，同目录只允许一个运行中的会话；每个会话一个 agent 进程，两轮之间保留，连接按 ACP 会话 id 把事件直接送进主会话或追问副本各自的通道；追问 `followup` 从主会话分出只读副本回答，不写主线程；每轮由一个监督任务收尾，轮次带编号，`session.json` 是建会话的提交点。`session/followup.rs` 是追问；`session/goal.rs` 是 Goal：统计 `ely tasks` 登记的清单、决定一轮之后是完成、卡住、续发还是重试，固定说明在 `core/src/goal.md`。`session/swarm.rs` 是 Swarm 的 Worker：每角色一条线程 `<角色>.jsonl` 与一个只读 agent，同角色排队、每会话最多 3 个同时跑，票据保存 `ely ask` 的结果。`core/src/workflow.rs` 是工作流文件（`~/.config/ely/workflows/<名>.md`，`.default` 记默认），内置工作流 `ely` 的 prompt 是 `core/src/workflow.md`。`core/src/ask.rs` 是 `ely ask`、`ely wait` 与 `ely tasks` 的命令行端：读 `core.json` 的端口与令牌，向 Core 的 `/api/ask`、`/api/wait`、`/api/tasks` 发 HTTP。集成测试的临时目录助手在 `core/tests/common/mod.rs`。测试桩 ACP agent 是 `core/tests/stub/agent.rs`，编成二进制 `ely-stub`（集成测试用 `CARGO_BIN_EXE_ely-stub`，发布只打 `ely`）；参数 `--delay <秒>`（只对 `session/new` 的会话，分叉副本立即回答）、`--crash-on <第几条>`、`--fork`、`--login`（拒绝建会话，要求登录）、`--ack`（收到主会话 prompt 先回 `stub: started`）、`--slow-fork`（分叉副本也等 `--delay`）、`--load <目录>`（声明并服务 `session/load`，各会话的 prompt 存在该目录，续接后的回答附上此前的 prompt）、`--touch`（prompt 含 `` `touch <文件>` `` 时先报执行类工具调用、再请求权限，批准才在会话目录建文件）、`--slow <秒>`（以 `SLOW` 开头的 prompt 再多等）、`--ask <ely 路径>` 与 `--home <目录>`（prompt 里每个 `` `ask <角色>: <消息>` `` 都在会话目录跑 `ely ask`，遇 `PENDING` 接着 `ely wait`，各步结果附在回答后）、`--tasks <ely 路径>`（prompt 含 `ely tasks` 时在会话目录写 5 项未完成的 TASKS.md 并跑 `ely tasks TASKS.md`，其后每个 prompt 勾掉一项）；每次回答把回答的字节数报成本轮 token 用量。`core/src/files.rs` 是会话目录的 3 个只读视图：目录树（`ignore` crate 按 .gitignore 过滤，改动文件排前）、读文本文件（不出会话目录，≤ 1 MiB）、相对建会话时记下的基准提交的 diff（调 `git` 命令行）。`core/src/remote.rs` 是代连其他机器的远程后端：`Remote` trait 列机器目录、开隧道，`HttpRemote` 按 hub 的形状访问 `GET /api/machines` 与 `/api/m/<id>`，`relay` 在本机前端与对端隧道之间转发帧（客户端一侧断开后最多 5 秒把已收帧送给上游）；`Core::set_remote` 换后端时关闭在用隧道。`core/src/protocol.rs` 是前端协议的全部类型，`core/src/server.rs` 是回环上的 HTTP（axum）：`GET /api/machines`、WebSocket 隧道 `/api/m/<机器 id>` 与 `POST /api/ask`、`/api/wait`、`/api/tasks`，凭 `Authorization: Bearer <本机令牌>`；会话变化与线程事件经 `Sessions::subscribe` 推送。TS 类型由 `ts-rs` 从 Rust 生成：`cargo test`（在 `core/` 下）写到 `app/src/protocol/`（`core/.cargo/config.toml` 设目录，u64 映射为 number），生成文件入库，改协议后重跑并提交。
- `tailnet/`：Go，tsnet 助手进程（tailscale.com v1.106.4），随 Core 分发。
- `hub-cloudflare/`：TypeScript Worker + SQLite Durable Object，自包含。
- `app/`：NSH v0.9.0 应用（TSX），`nsh.json` 在 `app/`，入口 `app/src/App.tsx`（`src/tsconfig.json` 继承 `src/.nsh/tsconfig.json`），文案在 `app/locales/app.yml`（`t()`，en 与 zh-CN），主题 `app/themes/orthographic.json`（取自组件库）。UI 只用 ELY-NSH 组件库（`ely/ui`）：`app/ext/ely-app` 是应用自己的 crate，Cargo git 依赖组件库（钉死提交）并把 `nsh-core` 指向同一 git tag v0.9.0，避免图里出现两份 `nsh-core`；屏幕只从 `app/src/ui/kit.ts`（≤ 20 个组件）引组件，尺寸取 `app/src/ui/tokens.ts`。`app/src/net/core.ts` 是 Core 客户端：读 `~/.config/ely/core.json` 连 `/api/m/local`，断线退避重连，每条打开的线程按最后序号补齐。`app/src/protocol/` 是生成的 TS 类型。手机端 libtailscale（提交 6e39932；iOS `c-archive`，Android `c-shared` 打成三 ABI 的 AAR）的 Rust 封装在 T39/T41 放进 `app/ext/`，依赖 `nsh-core` 0.9.0。`app/` 与其 crate 放 `rust-toolchain.toml`（stable，NSH 0.9.0 要 rustc ≥ 1.97）。测试：`nsh test .`（无头）；看真实画面加 `--target windows|macos|linux`；五平台构建 `nsh package --target windows|android|macos|ios|linux`。
- Rust 一律用 huacnlee cargo（https://huacnlee.github.io/cargo/），`cargo -V` 须含 `huacnlee/cargo`。
- 风格：正交工业风（组件库 token）；动效：液态流动 + 连续性，应用层动效 token 见 TASKS.md A7，UI 规范见 A11。
- 布局（2026-12-12 重做，A42）：左侧栏（新会话、搜索、按文件夹分组的会话、设置），右主栏（路径式标题、居中对话流、输入卡片）；设置也是侧栏；新建会话的文件夹经目标机器 Core 的 `dirs.list` 浏览选择，不手输路径。

## 规则

- 任务清单：`TASKS.md`，自上而下，不跳项。
- 用户可见文案由 writer 提供，原样写入。
- 手写文件 ≤ 1000 行（Cargo.lock 等工具生成的锁文件不计）；注释 ≤ 1 行；无 dead code；错误不吞，关键路径留日志。
- 只在本仓库目录内创建、修改、删除文件；仓库外只读（实验核对 agent 落盘记录）；临时文件放 `.tmp/`（不入库）。

## 机器

- 本机 Windows（RaidenMei）：windows target、Android 模拟器（见组件库 `docs/environment.md` 的独立 adb server）。
- Mac（`python scripts/remote.py mac exec ...`）：macos、ios 模拟器。
- Omarchy（`python scripts/remote.py omarchy exec ...`）：linux。
- 网关主机、用户、端口与密码取自环境变量 `ELY_REMOTE_HOST`、`ELY_REMOTE_USER`、`ELY_REMOTE_PORT_MAC`、`ELY_REMOTE_PORT_OMARCHY`、`ELY_REMOTE_PASS`，不入库。
- 三台机器已装 huacnlee cargo 0.103.0-2、nsh 0.9.0、Go、Node（2026-12-10 核对；Omarchy 的 Go 当日经 pacman 安装）。
