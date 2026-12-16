<div align="center">

<img src="assets/tokenpulse.svg" alt="TokenPulse Logo" width="84" height="84" />

<h1>TokenPulse</h1>

<p>
  <strong>Local-first AI Coding Observability &amp; Asset Workbench for Multi-Tool, Multi-Device Workflows</strong><br />
  Native Rust 2024 + Tauri v2 desktop app and headless server: unify usage, cost, live official quotas, session history, and MCP / Skills across your desktop, WSL, and remote Linux servers in one fast, private, loopback-first workbench.
</p>

<p>
  <a href="https://github.com/DoraJasmine/TokenPulse/releases/latest">
    <img src="https://img.shields.io/github/v/release/DoraJasmine/TokenPulse?style=flat-square&color=2563eb&label=Release" alt="Latest Release" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-10b981?style=flat-square" alt="MIT License" />
  </a>
  <img src="https://img.shields.io/badge/Rust-2024-ea580c?style=flat-square&logo=rust&logoColor=white" alt="Rust 2024" />
  <img src="https://img.shields.io/badge/Tauri-v2-0ea5e9?style=flat-square&logo=tauri&logoColor=white" alt="Tauri v2" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20WSL-6366f1?style=flat-square" alt="Platforms" />
</p>

<p>
  <a href="README.md">简体中文</a> · <strong>English</strong>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#why-tokenpulse">Highlights</a> ·
  <a href="#visual-tour">Visual Tour</a> ·
  <a href="#supported-ai-coding-tools">Supported Tools</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#documentation">Docs</a>
</p>

<br />

<img src="assets/screenshot.png" alt="TokenPulse Overview Workbench" width="100%" />

</div>

---

## Why TokenPulse?

Modern AI-assisted engineering rarely lives in a single tool or on a single machine. Developers jump between Claude Code, Codex, Kimi Code, Antigravity, ZCode, and more across Windows desktops, WSL distros, and remote Linux GPU/dev servers — leaving usage scattered, costs opaque, quotas invisible, sessions fragmented, and MCP / Skills configs duplicated by hand.

TokenPulse solves this from the ground up with a native, single-binary Rust architecture:

| Capability | How TokenPulse Delivers It |
| :--- | :--- |
| **Pure Native Rust 2024 + Tauri v2** | Zero Node.js runtime dependency, instant cold start, tiny memory footprint, native system tray integration, and a SQLite WAL incremental ledger. |
| **Query-Time Live Repricing** | Read-only incremental collectors ingest request-level usage from 8+ tools; queries dynamically apply custom pricing, FX rates, cache read/write discounts, and model aliases so historical costs stay accurate forever. |
| **One-Click SSH Deploy & Cross-OS Pairing** | Auto-detects `~/.ssh/config` hosts and passphrase-protected keys (auto-authorizing a dedicated passwordless `tokenpulse_ed25519` without touching your personal key). Installs sudo-free to `~/.local/bin/tokenpulse` on Linux with an auto-reconnecting encrypted SSH tunnel, or runs lightweight ~20 MB headless `tokenpulse-cli` on remote Windows machines (no heavy GUI required). |
| **True Multi-Device Aggregation** | Connection and page visibility are independent per device. Disconnecting keeps saved history. Hidden devices remain available in Settings. Paired remote nodes automatically pull read-only summaries every 15 seconds directly into unified Usage trends & rankings, 90-day heatmaps, workspaces, live quotas, and **multi-device Request Logs (with a dedicated Device column & CSV export)**, plus automatic remote version detection and **1-click remote service upgrades**. |
| **Live Official Quotas & Custom Capacity Estimation** | Track official 5h / 7d windows for Codex (including read-only reset card counts & expiry breakdown), Kimi Code, and Antigravity with color-coded membership tier badges and strict cross-device account isolation/merging. Invert full-window equivalent token/cost capacity across `85% / 90% / 95% / 98%` cache-hit tiers, with **customizable estimation sources (any combination of devices × tools)**. |
| **Unified Session Reader & 9-Tool MCP / Skills Matrix** | Browse local and remote sessions with sanitized full-width previews and one-click resume commands; manage global and project-level MCP servers (with JSON-RPC / HTTP health probes) and cross-tool Skills distribution with automatic pre-write backups. |
| **Full Cross-Platform Packaging & In-App Auto-Updater** | Official GitHub Releases ship Windows NSIS `setup.exe`, Linux `.AppImage`, `.rpm`, `.deb` (desktop & headless), `.tar.gz`, and automated `SHA256SUMS.txt` verification, paired with resumable in-app updates and smooth auto-restart. |
| **Privacy & Security by Design** | Main server binds strictly to `127.0.0.1` with `Host` and write-`Origin` enforcement, zero plaintext secret responses on GET, zero full-prompt persistence, and physically isolated `X-Dora-Session-Token` HMAC-authenticated remote ports. |

---

## Supported AI Coding Tools

| Tool | Usage & Cost | Live Official Quota | Session Reader | MCP Matrix | Skills Matrix |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Claude Code** | ✅ | — | ✅ | ✅ (Global + Project) | ✅ |
| **Codex (OpenAI)** | ✅ | ✅ (5h / 7d) | ✅ | ✅ (TOML) | ✅ |
| **Kimi Code** | ✅ | ✅ (5h / 7d) | ✅ | ✅ | ✅ |
| **Antigravity** | ✅ | ✅ (Hub RPC) | ✅ | ✅ | ✅ |
| **Grok Build / Cursor** | ✅ | — | ✅ | ✅ (Global + Project) | ✅ |
| **ZCode** | ✅ | — | ✅ | ✅ | ✅ |
| **dsh** | ✅ | — | ✅ | ✅ | ✅ |
| **Oh My Pi (omp)** | ✅ | — | ✅ | ✅ | ✅ |
| **Gemini CLI** | — | — | — | ✅ | ✅ |

> On Windows, TokenPulse also auto-discovers WSL distro log roots and automatically skips distros already covered by a paired remote peer to prevent double-counting.

---

## Visual Tour

### 1. Unified Usage Workbench, 90-Day Activity Heatmap & 4-Tab Details
Drill down by tool, device, workspace, model, or custom date range with a Token/Cost summary hero, 90-day activity heatmap, official quota consumption attribution, linked trend + ranking panels, and a 4-tab details table (**Request Logs / Models / Tools / Daily**) with CSV export.
When a Kimi Code request omits its reasoning effort, the log uses the agent’s setting at the time of the request. The collector retains that setting across incremental scans and restarts.

<img src="assets/screenshot-insights.png" alt="TokenPulse Insights and 90-Day Heatmap" width="100%" />

### 2. Multi-Device Live Quotas & Capacity Estimation
Monitor local and remote official quota windows in an equal-height unit-based account grid (with switched historical cards retained inline) paired with a sticky **Upcoming Resets** vertical timeline rail, 4px remaining meters with pace ticks, compact device chips, per-window freshness isolation, urgency-sorted diagnostics, Codex reset credit badges & expiry popovers, collapsible zero-usage secondary buckets, and compact consumption cards in Usage. The trend/estimation drawer stays collapsed by default (toggled via the top-right card chevron) so configuration and custom estimation source pickers remain immediately visible.

<img src="assets/screenshot-quota.png" alt="TokenPulse Live Quota and Estimation" width="100%" />

### 3. Sudo-Free SSH Provisioning, Built-In Tunnels & One-Click Remote Upgrades
Connect Linux and WSL machines right from **Settings → Multi-Device & Remote** with automatic architecture detection, managed SSH tunnels, 60-second overview aggregation, and one-click upgrades whenever remote nodes trail the local client version.

<img src="assets/screenshot-sync.png" alt="TokenPulse Multi-Device SSH Tunnel and Remote Upgrade" width="100%" />

### 4. Cross-Device Sessions Hub
Search and filter sessions across local and paired read-only devices with Antigravity mirror deduplication, threaded Codex subagent folding, and read-only local desktop host metadata/transcript fallback, inspect sanitized transcripts in a full-width reader, and copy native resume commands (`claude --resume`, `codex resume`, etc.) in one click.

<img src="assets/screenshot-sessions.png" alt="TokenPulse Sessions Hub" width="100%" />

### 5. 9-Tool MCP & Skills Asset Matrix
Manage global and project-scoped MCP servers with live JSON-RPC / HTTP health probes alongside a cross-tool Skills distribution matrix with automatic pre-write backups.

<table>
  <tr>
    <td width="50%">
      <img src="assets/screenshot-mcp.png" alt="MCP Server Matrix" width="100%" />
      <p align="center"><sub>Global &amp; Project MCP Matrix with Health Probes</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshot-skills.png" alt="Cross-Tool Skills Matrix" width="100%" />
      <p align="center"><sub>Cross-Tool Skills Matrix &amp; Directory Import</sub></p>
    </td>
  </tr>
</table>

### 6. Native Desktop Polish, About Page & Built-In Auto-Updater
Includes a custom native title bar, responsive collapsible sidebar, `Ctrl+K` Command Palette, light/dark themes, bilingual UI, system tray residency, diagnostics copy, and a built-in resumable updater.

<img src="assets/screenshot-about.png" alt="TokenPulse About and Updater" width="100%" />

---

## Installation

Download prebuilt binaries and installers from [GitHub Releases](https://github.com/DoraJasmine/TokenPulse/releases/latest) (every release includes verified `SHA256SUMS.txt`):

| Platform | Artifact | Best For |
| :--- | :--- | :--- |
| **Windows (x64)** | `TokenPulse-<ver>-x64-setup.exe` | Desktop NSIS installer with silent in-app auto-updates, optional autostart & desktop shortcut |
| **Linux Universal Desktop (x64)** | `TokenPulse-<ver>-x86_64.AppImage` | Portable desktop bundle across Arch, Fedora, Ubuntu, Debian, openSUSE, and more |
| **Fedora / RHEL / openSUSE** | `tokenpulse-<ver>-1.x86_64.rpm` | Native RPM desktop package |
| **Debian / Ubuntu Desktop** | `tokenpulse_<ver>_amd64.deb` | Native DEB desktop package |
| **Linux Headless / WSL** | `tokenpulse_<ver>_amd64-headless.deb` or `tokenpulse-<ver>-linux-x86_64.tar.gz` | Headless servers / WSL (or let the desktop app deploy sudo-free over SSH automatically) |

### Quick Commands

```bash
# Linux AppImage
chmod +x TokenPulse-*.AppImage
./TokenPulse-*.AppImage

# Debian / Ubuntu Desktop
sudo apt install ./tokenpulse_*_amd64.deb

# Fedora / RHEL Desktop
sudo dnf install ./tokenpulse-*-1.x86_64.rpm

# Headless Linux Binary
tar -xzf tokenpulse-*-linux-x86_64.tar.gz
./tokenpulse web -p 3847 --no-open
```

### Build from Source

Prerequisites: Rust 1.85+ (Edition 2024), Node.js 22.13+ (build/test only; zero runtime Node dependency).

```bash
git clone https://github.com/DoraJasmine/TokenPulse.git
cd TokenPulse

# 1. Build frontend assets (embedded into the Rust binary)
npm --prefix frontend ci
npm --prefix frontend run build

# 2. Run headless server (Web UI at http://127.0.0.1:3847)
cargo run --release --locked -p dm-cli -- web -p 3847

# 3. Or build the native Tauri v2 desktop app
cargo build --release --locked -p dm-desktop --bin TokenPulse
```

### Desktop Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl+K` | Open global Command Palette |
| `Ctrl+1` – `Ctrl+4` | Switch between Usage / Quota / Sessions / Extensions (`Ctrl+5` for Skills) |
| `Ctrl+,` | Open Settings |
| `Ctrl+R` / `F5` | Refresh data and trigger incremental scan |
| `Ctrl+B` / `Alt+←` / `Alt+→` | Toggle sidebar / navigate history back & forward |

---

## Architecture

TokenPulse is organized as a modular Cargo workspace where desktop and headless deployments share the same Rust engine and embedded React 19 + Tailwind CSS v3 + native SVG UI bundle:

```mermaid
flowchart LR
  subgraph Sources["Local & WSL Sources"]
    Logs["8+ AI Tool JSONL / SQLite / JSON Logs"]
    Ext["9-Tool MCP & Skills Configs"]
    Official["Official Quota APIs (Codex / Kimi / Antigravity)"]
  end

  subgraph Core["Rust 2024 Core Engine"]
    CoreLib["dm-core\nDomain Types, Pricing & Model Aliases"]
    Collect["dm-collect\nIncremental Scanners & Session Parsers"]
    Store["dm-store\nSQLite WAL Ledger & Cursors"]
    Server["dm-server\nAxum Loopback API / SSE\nSync / Quotas / SSH Tunnels / Updater"]
  end

  subgraph Surface["Client & Remote Fleet"]
    Desktop["Tauri v2 Desktop App\nTray / Window State / React 19 UI"]
    Remote["Remote Read-Only Nodes\nHMAC Token / Auto-Aggregation / 1-Click Upgrade"]
  end

  Logs --> Collect --> Store
  CoreLib --> Collect
  CoreLib --> Store
  Store --> Server
  Ext --> Server
  Official --> Server
  Server <--> Desktop
  Server <-->|"SSH Tunnel / Direct"| Remote
```

---

## CLI Quick Reference

```bash
tokenpulse web -p 3847                      # Launch local workbench and open browser
tokenpulse web -p 3847 -d --no-open         # Run headless daemon (~20 MB RAM)
tokenpulse status --style json              # Inspect daemon status & today's usage (json/plain/tmux)
tokenpulse stop                             # Gracefully stop the running background daemon
tokenpulse tools                            # Inspect local tool roots & MCP/Skills capabilities
tokenpulse sync status                      # Inspect multi-device summary sync (or `sync run`)
tokenpulse usage summary --range 7d         # Query 7-day usage summary offline (or `usage records`)
```

---

## Documentation

Comprehensive Chinese documentation covering every subsystem is maintained under [`docs/`](docs/README.md):

- [Documentation Index](docs/README.md) · [Feature Overview](docs/features.md) · [Architecture](docs/architecture.md)
- [Multi-Device Sync & SSH Remote Deploy](docs/sync.md) · [Quota & Capacity Estimation](docs/quota-capacity-estimation.md)
- [Supported Tools](docs/tools.md) · [Pricing & Live Repricing](docs/pricing.md) · [Sessions](docs/sessions.md)
- [Deployment & Packaging](docs/deployment.md) · [Release Process](docs/release.md) · [Development Guide](docs/development.md)
- [Configuration](docs/configuration.md) · [HTTP / SSE API](docs/api.md) · [CLI Reference](docs/cli.md)
- [Privacy & Security](docs/privacy.md) · [Limitations](docs/limitations.md) · [Changelog](CHANGELOG.md)

---

## License

Released under the [MIT License](LICENSE).
