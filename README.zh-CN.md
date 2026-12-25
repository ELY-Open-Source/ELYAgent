<p align="center">
  <a href="https://github.com/ELY-Open-Source/ELYAgent/releases/latest">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-zh-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/hero-zh-light.svg">
      <img src=".github/assets/hero-zh-light.svg" width="100%" alt="Ely Agent —— 你的编码助手。关掉窗口照跑。">
    </picture>
  </a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-CC4A14" alt="MIT 许可"></a>
  <a href="https://github.com/ELY-Open-Source/ELYAgent/releases/latest"><img src="https://img.shields.io/github/v/release/ELY-Open-Source/ELYAgent?label=release&color=CC4A14" alt="最新版本"></a>
  <a href="https://github.com/ELY-Open-Source/ELYAgent/releases"><img src="https://img.shields.io/github/downloads/ELY-Open-Source/ELYAgent/total?label=downloads&color=CC4A14" alt="总下载量"></a>
  <a href="https://agentclientprotocol.com"><img src="https://img.shields.io/badge/protocol-ACP-1D1D1F" alt="Agent Client Protocol"></a>
  <img src="https://img.shields.io/badge/core-Rust-1D1D1F" alt="Core 用 Rust 编写">
</p>

<p align="center">
  <strong><a href="#下载">下载</a></strong> &nbsp;·&nbsp; <a href="#开始使用">开始使用</a> &nbsp;·&nbsp; <a href="#如何运作">如何运作</a> &nbsp;·&nbsp; <a href="#开发者指南">开发者指南</a>
</p>

Ely 是一款**面向编码 agent 的桌面与手机应用**，由常驻每台机器的 Rust 守护进程 **Ely Core** 驱动，界面用 NSH 一套代码构建，覆盖 macOS、Windows、Linux、iOS 与 Android。

- **十款 CLI，用你自己的账号。** 经 ACP 接入 Claude Code、Codex、Antigravity、OpenCode、pi、omp、Devin、Grok Build、Factory 与 Kimi Code，也可添加其他支持 ACP 的 agent。你先装好并登录这些 CLI，Ely 直接使用你已有的账号和额度。
- **关掉界面，任务照常在跑。** 会话跑在本机的 Ely Core 里，不依赖窗口开着。应用更新或重启后，中断不超过 2 小时的一轮会自动续跑；额度用完时会等到重置再继续。
- **对话记录留在你自己的机器上。** 没有 Ely 账号，也没有 Ely 的服务器；远程连接走你自己的 Cloudflare Worker（只转发、不保存）或 Tailscale。需要注意，各个 agent 仍会把内容发给各自的模型服务商。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/main-zh-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/main-zh-light.webp">
    <img src=".github/assets/main-zh-light.webp" width="100%" alt="Ely 主窗口截图，展示侧栏会话列表、对话流与底部输入区。">
  </picture>
</p>

## 功能一览

| 功能 | 做什么 |
| --- | --- |
| **Goal** | 让 agent 按一份任务清单持续推进，直到全部完成；连续 3 轮没有进展时自动停下。 |
| **Swarm** | 主 agent 可同时咨询多个只读 Worker（如 advisor、reviewer、writer），每个角色独立指定 agent 与模型。只有主 agent 能修改文件。 |
| **检查点与回退** | 每轮自动留检查点，支持同时回退文件与对话，也支持撤销回退。如果回退会删掉未存档的内容，会整次拒绝以防误删。 |
| **审批与插话** | 用数字键响应审批与 agent 提问；「本会话始终允许」仅对认得的常用程序、同一网站或会话文件夹内的文件出现。任务进行中可以直接插话，不必先停下。 |
| **右侧面板** | 集中查看本轮改动 diff、目录文件、Worker 状态与只读追问（不写入主会话）。提交、推送与创建 PR 直接在应用内完成。 |
| **自动化** | 按计划定时在指定文件夹开启新会话。 |
| **MCP 与技能** | MCP 服务器配置一次即可供各 agent 共用；技能在输入区键入 `/` 直接调用。 |

<details>
<summary>十款内置 agent 与启动命令</summary>

| Agent | 检测 | 启动命令 |
| --- | --- | --- |
| Claude Code | `claude` | `npx -y @agentclientprotocol/claude-agent-acp` |
| Codex | `codex` | `npx -y @agentclientprotocol/codex-acp` |
| Antigravity | `agy` | `agy acp` |
| OpenCode | `opencode` | `opencode acp` |
| pi | `pi` | `npx -y pi-acp` |
| omp | `omp` | `omp --mode acp` |
| Devin | `devin` | `devin acp` |
| Grok Build | `grok` | `npx -y @xai-official/grok agent stdio` |
| Factory | `droid` | `droid exec --output-format acp-daemon` |
| Kimi Code | `kimi` | `kimi acp` |

Claude Code、Codex、pi 与 Grok Build 经 `npx` 启动，还需要装好 [Node.js](https://nodejs.org)。

</details>

## 界面一览

<table>
<tr>
<td align="center" width="62%"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/approval-zh-dark.webp"><img src=".github/assets/approval-zh-light.webp" width="100%" alt="Ely 审批卡片截图，显示编号选项与限定范围的「本会话始终允许」选项。"></picture><br><sub>编号审批卡片，支持按数字键作答</sub><br><br><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/changes-zh-dark.webp"><img src=".github/assets/changes-zh-light.webp" width="100%" alt="Ely 右侧面板截图，显示本轮改动的文件 diff 与 Git 提交推送操作。"></picture><br><sub>右侧面板查看本轮改动并提交推送</sub></td>
<td align="center" width="38%"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/phone-zh-dark.webp"><img src=".github/assets/phone-zh-light.webp" width="100%" alt="Ely 手机端的一个会话。"></picture><br><sub>在手机上查看进度与审批请求</sub></td>
</tr>
</table>

## 如何运作

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/layers-zh-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/layers-zh-light.svg">
    <img src=".github/assets/layers-zh-light.svg" width="100%" alt="三层结构：桌面与手机上的 Ely 应用、每台机器上的 Ely Core、由它经 ACP 启动的 agent CLI。">
  </picture>
</p>

Ely 界面连接本机常驻的 Rust 守护进程 Ely Core，再由 Core 经 ACP 启动并管理各个编码 agent CLI。会话状态保存在 Core 中，关闭应用窗口不会打断正在进行的任务。其他电脑和手机通过你自己的 Cloudflare Worker 中转或 Tailscale 连回这台机器上的 Core。

| | Cloudflare Worker（Hub） | Tailscale |
| --- | --- | --- |
| **要准备什么** | 一个免费的 Cloudflare 账号 | 一个 Tailscale 账号（无需额外安装 Tailscale 应用） |
| **怎么连** | 在 Ely 里点一下部署 Worker，随后绑定设备 | 在各设备的 Ely 内直接登录 Tailscale |
| **数据经过哪里** | 经你自己的 Worker 转发，hub 不保存对话内容 | 在你的 Tailscale 网络内于设备间直连传输 |

## 下载

各桌面端安装包与 Android APK 均可在 [GitHub Releases](https://github.com/ELY-Open-Source/ELYAgent/releases/latest) 下载，桌面端均随包内置 Ely Core。

| 平台 | 安装包 |
| --- | --- |
| **macOS** | 仅支持 Apple 芯片（`.dmg`，已签名并公证） |
| **Windows** | x64 安装包（未做代码签名，首次运行可能弹出 SmartScreen 提示） |
| **Linux** | x86_64 架构的 AppImage 与 `.deb` 包 |
| **Android** | APK 安装包 |
| **iOS** | 目前仅通过 TestFlight 分发，暂无公开链接 |

## 开始使用

1. 在终端里装好至少一个支持的 agent CLI（如 Claude Code 或 Codex）并完成登录。
2. 打开 Ely，选择你要处理的项目文件夹。
3. 发送第一条消息。

---

## 开发者指南

### 仓库结构

| 路径 | 说明 |
| --- | --- |
| `core/` | Rust：每台机器上常驻的 Ely Core（`ely`） |
| `app/` | TSX：五个平台共用的 NSH 应用，原生扩展在 `ext/` |
| `tailnet/` | Go：随 Core 分发的 Tailscale 助手 |
| `hub-cloudflare/` | TypeScript：部署在你自己账号上、负责设备间转发的 Worker（[README](hub-cloudflare/README.md)） |
| `packaging/` | 各平台的打包脚本与更新说明 |
| `scripts/` | 核对脚本、远程执行，以及本页插图的绘制脚本 |

### 构建

需要 Rust（配 [huacnlee/cargo](https://huacnlee.github.io/cargo/)）、Go，hub 另需 Node.js。NSH 钉在一个版本上，`packaging/nsh.sh` 把它装进 `.tmp/nsh` 并输出路径。Windows 上在 Git Bash 里运行。

```sh
export PATH="$(bash packaging/nsh.sh):$PATH"
(cd core && cargo run --bin ely -- up)         # 守护进程，让它一直开着
(cd app && nsh run .)                          # 另开一个终端：应用，改动即时生效
```

开发版与已安装的 Ely 共用同一个数据目录 `~/.config/ely`，先退出已安装的那个。

### 测试

```sh
(cd core && cargo test && cargo clippy)        # 同时重新生成协议类型
(cd app && nsh check && nsh test .)
(cd tailnet && go vet ./... && go test ./...)
(cd hub-cloudflare && npm ci && npm run check && npm test)
```

### 文档

| 文档 | 用途 |
| --- | --- |
| [PRD.md](PRD.md) | 产品需求 |
| [AGENTS.md](AGENTS.md) | 规则、约定与命令；改代码前先读 |
| [TASKS.md](TASKS.md) | 任务与假设 |
| [docs/invariants.md](docs/invariants.md) | 不变量、修过的 bug 与已知限制，以及守住它们的测试 |
| [docs/acceptance.md](docs/acceptance.md) | 验收记录 |
| [docs/research.md](docs/research.md) | 与其他 agent 应用的对比 |
| [docs/experiments.md](docs/experiments.md) | 设计背后的实验记录 |

## 许可

自有代码采用 MIT 许可（[LICENSE](LICENSE)）。第三方组件保留各自许可；随包字体 IBM Plex Sans SC 与 Maple Mono 采用 SIL Open Font License（[Plex](app/ext/ely-app/assets/fonts/OFL-IBMPlexSansSC.txt)、[Maple Mono](app/ext/ely-app/assets/fonts/OFL-MapleMono.txt)）。
