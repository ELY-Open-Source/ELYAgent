<p align="center">
  <a href="https://github.com/ELY-Open-Source/ELYAgent/releases/latest">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-en-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/hero-en-light.svg">
      <img src=".github/assets/hero-en-light.svg" width="100%" alt="Ely Agent — Your coding agents. They keep running.">
    </picture>
  </a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-CC4A14" alt="MIT License"></a>
  <a href="https://github.com/ELY-Open-Source/ELYAgent/releases/latest"><img src="https://img.shields.io/github/v/release/ELY-Open-Source/ELYAgent?label=release&color=CC4A14" alt="Latest release"></a>
  <a href="https://github.com/ELY-Open-Source/ELYAgent/releases"><img src="https://img.shields.io/github/downloads/ELY-Open-Source/ELYAgent/total?label=downloads&color=CC4A14" alt="Total downloads"></a>
  <a href="https://agentclientprotocol.com"><img src="https://img.shields.io/badge/protocol-ACP-1D1D1F" alt="Agent Client Protocol"></a>
  <img src="https://img.shields.io/badge/core-Rust-1D1D1F" alt="Core written in Rust">
</p>

<p align="center">
  <strong><a href="#download">Download</a></strong> &nbsp;·&nbsp; <a href="#get-started">Get started</a> &nbsp;·&nbsp; <a href="#how-it-works">How it works</a> &nbsp;·&nbsp; <a href="#for-developers">For developers</a>
</p>

Ely is a **desktop and mobile app for coding agents**, backed by a local Rust daemon (**Ely Core**) and built with NSH across macOS, Windows, Linux, iOS, and Android.

- **Ten CLIs, your own accounts.** Connect Claude Code, Codex, Antigravity, OpenCode, pi, omp, Devin, Grok Build, Factory, and Kimi Code over ACP—or add any other ACP-compatible agent. Install and sign in to the CLIs yourself; Ely uses your existing accounts and quotas.
- **Close the window, keep the work going.** Sessions run inside Ely Core on your machine, not in the UI. After an update or restart, a turn interrupted for under two hours resumes on its own, and turns that hit a limit wait for it to reset and continue.
- **Your transcripts stay on your disk.** There is no Ely account and no Ely server; remote access goes through your own Cloudflare Worker (relay only, no storage) or Tailscale. Note that each agent CLI still sends prompts and context to its own model provider.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/main-en-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/main-en-light.webp">
    <img src=".github/assets/main-en-light.webp" width="100%" alt="Ely main window showing the session sidebar, conversation thread, and composer.">
  </picture>
</p>

## At a glance

| Feature | What it does |
| --- | --- |
| **Goal** | The agent works through a task list until every item is done, and stops automatically after three consecutive turns with no progress. |
| **Swarm** | The main agent consults multiple read-only Workers (such as advisor, reviewer, or writer), each with its own agent and model. Only the main agent can edit files. |
| **Checkpoints & rewind** | Every turn saves a checkpoint so you can rewind both files and conversation—and undo a rewind. If rewinding would delete content no checkpoint holds, the whole operation is refused. |
| **Approvals & steering** | Answer prompts and agent questions with number keys; "Allow for session" appears only for recognized common programs, the same site, or files inside the session folder. Send queued messages mid-turn without stopping the agent. |
| **Side panel** | View per-turn diffs, session files, Workers, and read-only follow-up questions that never pollute the main thread. Commit, push, and open pull requests right in the app. |
| **Automations** | Schedule new sessions to start automatically in a chosen folder. |
| **MCP & skills** | Configure MCP servers once and share them across all agents. Invoke skills from the composer with `/`. |

<details>
<summary>The ten built-in agents and how Ely starts them</summary>

| Agent | Detected by | Start command |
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

Claude Code, Codex, pi and Grok Build start through `npx`, so they also need [Node.js](https://nodejs.org).

</details>

## See it in action

<table>
<tr>
<td align="center" width="62%"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/approval-en-dark.webp"><img src=".github/assets/approval-en-light.webp" width="100%" alt="Ely approval card with numbered options and a scoped Allow for session choice."></picture><br><sub>Numbered approval prompt with scoped session allow</sub><br><br><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/changes-en-dark.webp"><img src=".github/assets/changes-en-light.webp" width="100%" alt="Ely side panel displaying per-turn file diffs and Git commit and push controls."></picture><br><sub>Per-turn diff and Git actions in side panel</sub></td>
<td align="center" width="38%"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/phone-en-dark.webp"><img src=".github/assets/phone-en-light.webp" width="100%" alt="An Ely session on a phone screen."></picture><br><sub>Check progress and approve from your phone</sub></td>
</tr>
</table>

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/layers-en-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/layers-en-light.svg">
    <img src=".github/assets/layers-en-light.svg" width="100%" alt="Three layers: the Ely app on desktop and phone, Ely Core on each machine, and the agent CLIs it launches over ACP.">
  </picture>
</p>

The Ely app talks to Ely Core, a local Rust daemon running on each machine, which launches and manages your coding agent CLIs over ACP. Because sessions live in Core rather than the window, closing the app leaves running work untouched. Other computers and phones connect to that same Core either through your own Cloudflare Worker hub or over Tailscale.

| | Cloudflare Worker (Hub) | Tailscale |
| --- | --- | --- |
| **What you need** | A free Cloudflare account | A Tailscale account (no Tailscale app needed) |
| **How to connect** | Deploy the Worker with one click inside Ely, then link your devices | Sign in to Tailscale directly inside Ely on each device |
| **Where data goes** | Relayed through your own Worker; nothing is stored on the hub | Directly across your Tailscale network between your devices |

## Download

Download desktop installers and the Android APK from [GitHub Releases](https://github.com/ELY-Open-Source/ELYAgent/releases/latest). Every desktop build bundles Ely Core.

| Platform | Package |
| --- | --- |
| **macOS** | Apple silicon only (`.dmg`, signed and notarized) |
| **Windows** | x64 installer (unsigned; Windows SmartScreen may show a warning on first run) |
| **Linux** | x86_64 AppImage and `.deb` packages |
| **Android** | APK package |
| **iOS** | Distributed via TestFlight only for now; no public link yet |

## Get started

1. Install at least one supported agent CLI (such as Claude Code or Codex) and sign in to it in your terminal.
2. Open Ely and choose the project folder you want to work in.
3. Send a message.

---

## For developers

### Repository layout

| Path | Contents |
| --- | --- |
| `core/` | Rust: Ely Core, the daemon on each machine (`ely`) |
| `app/` | TSX: the NSH app for all five platforms, with its native extensions in `ext/` |
| `tailnet/` | Go: the Tailscale helper shipped with Core |
| `hub-cloudflare/` | TypeScript: the self-hosted Worker that relays between devices ([README](hub-cloudflare/README.md)) |
| `packaging/` | Packaging scripts for each platform, and the update notes |
| `scripts/` | Checks, remote runs, and the drawings on this page |

### Build

You need Rust with [huacnlee/cargo](https://huacnlee.github.io/cargo/), Go, and Node.js for the hub. NSH is pinned to one version; `packaging/nsh.sh` installs it into `.tmp/nsh` and prints its path. On Windows, run these in Git Bash.

```sh
export PATH="$(bash packaging/nsh.sh):$PATH"
(cd core && cargo run --bin ely -- up)         # the daemon; leave it running
(cd app && nsh run .)                          # in another terminal: the app, with hot reload
```

A development build uses the same data folder as an installed Ely, `~/.config/ely`, so quit that one first.

### Test

```sh
(cd core && cargo test && cargo clippy)        # also regenerates the protocol types
(cd app && nsh check && nsh test .)
(cd tailnet && go vet ./... && go test ./...)
(cd hub-cloudflare && npm ci && npm run check && npm test)
```

### Documents

Written in Chinese.

| Document | Purpose |
| --- | --- |
| [PRD.md](PRD.md) | Product requirements |
| [AGENTS.md](AGENTS.md) | Rules, conventions and commands; read it before changing code |
| [TASKS.md](TASKS.md) | Tasks and assumptions |
| [docs/invariants.md](docs/invariants.md) | Invariants, fixed bugs and known limits, with the tests that hold them |
| [docs/acceptance.md](docs/acceptance.md) | Acceptance records |
| [docs/research.md](docs/research.md) | Comparison with other agent apps |
| [docs/experiments.md](docs/experiments.md) | Experiments behind the design |

## License

MIT ([LICENSE](LICENSE)). Third-party components keep their own licenses; the bundled fonts, IBM Plex Sans SC and Maple Mono, are under the SIL Open Font License ([Plex](app/ext/ely-app/assets/fonts/OFL-IBMPlexSansSC.txt), [Maple Mono](app/ext/ely-app/assets/fonts/OFL-MapleMono.txt)).
