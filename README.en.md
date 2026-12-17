<div align="center">

<img src="assets/tokenpulse.svg" alt="TokenPulse Logo" width="84" height="84" />

<h1>TokenPulse</h1>

<p>
  <strong>Local-first AI Coding Observability &amp; Asset Workbench for Multi-Tool, Multi-Device Workflows</strong><br />
  Native Rust 2024 + Tauri v2 desktop app and headless server: unify usage, cost, live official quotas, session history, and MCP / Skills across your desktop, WSL, and remote Linux / Windows dev machines in one fast, private, loopback-first workbench.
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
  <a href="#v30-architecture-evolution">v3.0 Evolution</a> ·
  <a href="#why-tokenpulse">Highlights</a> ·
  <a href="#visual-tour">Visual Tour</a> ·
  <a href="#supported-ai-coding-tools">Supported Tools</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#documentation">Docs</a>
</p>

<br />

<img src="assets/screenshot.png" alt="TokenPulse v3.0 Unified Usage Workbench" width="100%" />

</div>

---

## v3.0 Architecture Evolution

**TokenPulse v3.0** is the first major release of the unified **Rust 2024 + Tauri v2 + React 19 + SQLite WAL** architecture, superseding the early pre-desktop Node.js CLI/Web implementation:

| Dimension | Legacy Pre-Desktop Architecture (Node.js Web/CLI) | TokenPulse v3.0 (Rust 2024 + Tauri v2 + SQLite WAL) |
| :--- | :--- | :--- |
| **Runtime & Desktop UX** | Terminal-launched local web server accessed in browser; required Node.js runtime with no native tray or window state | Native Tauri v2 desktop app (custom titlebar, collapsible sidebar, system tray, window memory, single-instance focus, shortcuts) plus zero-GUI headless CLI/Web daemon sharing one Rust engine |
| **Storage & Query Engine** | File scan caches and in-memory aggregation with slower cold starts and pagination | Dual SQLite WAL ledgers — `usage.sqlite3` (V1–V14 migrations + daily / TTFT / output speed rollups) and `quota.sqlite3`, capped `16 MiB` page cache and read pool of `2`, with CTE pagination-before-pricing delivering **>18× faster** session queries |
| **Footprint & Distribution** | External Node.js + `node_modules` overhead; no unified installers or in-app updater | ~**8–20 MB** headless RAM and ~**7 MB** Windows NSIS installer; full cross-platform packages (Windows + Linux) with `SHA256SUMS.txt`-verified resumable in-app auto-updates |
| **Official Quota & Identity** | Loose JSON caches with string-heuristic merging prone to duplicate cards on account switches | Typed `AccountIdentity` / `ProbeOutcome` gating + dedicated `quota.sqlite3` with `quota_aliases` folding to separate multi-account setups and merge cross-device identical accounts cleanly |
| **Workbench Architecture** | Overlapping Overview & Insights tabs with full-page flashes on filter updates | Consolidated **5-tab workbench (Usage / Quota / Sessions / Extensions / Settings)**, two-surface design system, accessible custom controls, lazy-loaded routes, and flash-free snapshot filtering |
| **Multi-Device & Security** | Shared-directory file sync with limited cross-device session and deployment support | `RemoteNode` direct/SSH-tunnel pairing, sudo-free 1-click deploy & remote upgrades, and `scrypt + AES-256-GCM` end-to-end encrypted workspace path sync |

> Existing installations using `~/.doramonitor-rewrite/` migrate automatically to `~/.tokenpulse/` on first launch while preserving historical ledgers and settings.

---

## Why TokenPulse?

Modern AI-assisted engineering spans multiple tools and machines — Claude Code, Codex, Kimi Code, Antigravity, Oh My Pi, ZCode, and more across desktops, WSL, and remote Linux / Windows servers. TokenPulse brings local-first observability and asset management into one native workbench:

| Capability | How TokenPulse Delivers It |
| :--- | :--- |
| **Query-Time Live Repricing** | Read-only incremental collectors ingest request-level metadata (4-way tokens, reasoning effort, TTFT latency, output speed) from **8 AI coding tools**; queries dynamically apply built-in/custom pricing, peak/off-peak & long-context tiers, FX rates, and model aliases so historical costs stay accurate forever. |
| **Unified Usage & 90-Day Heatmap Linkage** | Combines hero KPIs, **dual-column Tool & Model contribution leaderboards (proportion bar, share, cache hit rate, tokens)**, a 90-day activity heatmap, and official quota consumption; clicking any heatmap day cross-filters the entire page down to that single day alongside interactive trends and 4-tab detail tables with CSV export. |
| **Multi-Device Live Official Quotas** | Tracks official 5h / 7d windows for Codex (including reset credit counts & 7-day expiry warnings), Kimi Code, and Antigravity with membership tier badges, automatic cross-device same-account merging, switched historical account retention, and urgency-sorted diagnostics. |
| **One-Click SSH Deploy & Cross-OS Pairing** | Auto-detects `~/.ssh/config` hosts and passphrase-protected keys (optionally authorizing a dedicated passwordless `tokenpulse_ed25519` key without modifying your original key). Deploys sudo-free to `~/.local/bin/tokenpulse` on Linux/WSL with managed encrypted tunnels, runs lightweight headless `tokenpulse-cli` on remote Windows hosts, exposes independent per-device connection & visibility toggles, and supports **1-click remote service upgrades**. |
| **Unified Sessions Hub & 9-Tool Extension Matrix** | Search and read local and remote sessions with desktop-host archive status sync, Codex subagent threading, and one-click native resume commands; manage global/project MCP servers (with live JSON-RPC / HTTP health probes) and cross-tool Skills across **9 tools** with automatic pre-write backups. |
| **Privacy & Security by Design** | Main server binds strictly to `127.0.0.1` with `Host` and write-`Origin` enforcement, zero plaintext secret responses on GET, zero full-prompt persistence, physically isolated HMAC-authenticated (`X-Dora-Session-Token`) remote read-only ports, and E2E-encrypted remote workspace paths. |

---

## Supported AI Coding Tools

| Tool | Usage & Cost | Live Official Quota | Session Reader | MCP Matrix | Skills Matrix |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Claude Code** | ✅ | — | ✅ | ✅ (Global + Project) | ✅ |
| **Codex (OpenAI)** | ✅ | ✅ (5h / 7d + Reset Credits) | ✅ | ✅ (TOML) | ✅ |
| **Kimi Code** | ✅ | ✅ (5h / 7d) | ✅ | ✅ | ✅ |
| **Antigravity** | ✅ | ✅ (Hub RPC 5h / 7d) | ✅ | ✅ | ✅ |
| **Oh My Pi (omp)** | ✅ | — | ✅ | ✅ | ✅ |
| **ZCode** | ✅ | — | ✅ | ✅ | ✅ |
| **dsh** | ✅ | — | ✅ | ✅ | ✅ |
| **Grok Build / Cursor** | ✅ | — | — | ✅ (Global + Project) | ✅ |
| **Gemini CLI** | — | — | — | ✅ | ✅ |

> On Windows, TokenPulse auto-discovers WSL distro log roots and skips distros/tools already covered by a paired remote peer to prevent double-counting.

---

## Visual Tour

### 1. Unified Usage Workbench, Trends & 4-Tab Details
The top fold brings together multi-dimensional filters, hero KPIs with dual-column Tool & Model contribution leaderboards (including cache hit rate), a 90-day activity heatmap with single-day full-page cross-filtering, and official quota consumption. Scrolling down reveals hourly/daily bar and line trends, 4-tab detail tables (**Request Logs / Models / Tools / Daily**) with a dedicated Device column, vector model icons, reasoning effort badges, average TTFT, output speed (`tok/s`), CSV export, and workspace slices.

<img src="assets/screenshot-usage-details.png" alt="TokenPulse Usage Trends and 4-Tab Details" width="100%" />

### 2. Multi-Device Live Quotas
Backed by the dedicated `quota.sqlite3` ledger and typed identity gating, the Quota workbench displays all devices directly and automatically merges identical accounts across hosts — pairing an adaptive equal-height account grid with a sticky **Upcoming Resets** timeline, remaining meters with pace markers, device tags, Codex reset credit expiry popovers, retained historical accounts, and urgency-sorted diagnostics. Trend charts remain collapsed in each card header so quota configuration stays immediately accessible below.

<img src="assets/screenshot-quota.png" alt="TokenPulse Live Quota Workbench" width="100%" />

### 3. Sudo-Free SSH Provisioning, Built-In Tunnels & One-Click Remote Upgrades
Manage WSL, Linux servers, and remote Windows hosts right from **Settings → Devices & Remote**: pick hosts from `~/.ssh/config`, unlock passphrase-protected keys, deploy sudo-free over SSH with managed encrypted tunnels, control connection and page visibility independently per device, sync encrypted workspace paths, and upgrade outdated remote nodes in one click.

<img src="assets/screenshot-sync.png" alt="TokenPulse Multi-Device SSH Tunnel and Remote Upgrade" width="100%" />

### 4. Cross-Device Sessions Hub
Filter local and remote sessions by device, tool, archive status, sort order, and keywords with workspace-grouped `Token` totals, read-only desktop host archive status sync, Antigravity mirror deduplication, and threaded Codex subagent folding; click any session for a sanitized full-width reader and one-click native resume commands (`claude --resume`, `codex resume`, etc.).

<img src="assets/screenshot-sessions.png" alt="TokenPulse Cross-Device Sessions Hub" width="100%" />

### 5. 9-Tool MCP & Skills Asset Matrix
Manage extension assets across 9 AI coding tools from one matrix: toggle, edit, clone, import, and run live JSON-RPC / HTTP health probes on global and project-scoped MCP servers on the left, and distribute shared Skills across tools with automatic pre-write backups on the right.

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
Includes a custom frameless titlebar, collapsible sidebar, `Ctrl+K` Command Palette, light/dark themes, bilingual UI, system tray residency, diagnostics copy, and a `SHA256SUMS.txt`-verified resumable in-app updater.

<img src="assets/screenshot-about.png" alt="TokenPulse v3.0 About and Updater" width="100%" />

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
| `Ctrl+1` – `Ctrl+5` | Switch between Usage / Quota / Sessions / MCP / Skills |
| `Ctrl+,` | Open Settings |
| `Ctrl+R` / `F5` | Refresh data and trigger incremental scan |
| `Ctrl+B` / `Alt+←` / `Alt+→` | Toggle sidebar / navigate history back & forward |

---

## Architecture

TokenPulse uses a strict acyclic Cargo workspace where desktop and headless deployments share one Rust engine and embedded React 19 + Tailwind CSS v3 + native SVG UI bundle:

```mermaid
flowchart LR
  subgraph Sources["Local & WSL Sources"]
    Logs["8-Tool JSONL / SQLite / JSON Logs"]
    Ext["9-Tool MCP & Skills Configs"]
    Official["Official Quota APIs (Codex / Kimi / Antigravity)"]
  end

  subgraph Core["Rust 2024 Core Engine"]
    CoreLib["dm-core\nDomain Types, Pricing & Model Aliases"]
    Collect["dm-collect\nIncremental Scanners & Session Parsers"]
    Store["dm-store\nusage.sqlite3 (WAL V1-V14)\n+ quota.sqlite3 Dedicated Quota Ledger"]
    Server["dm-server\nAxum Loopback API / SSE\nIdentity Gate / Extensions / SSH Tunnels / Encrypted Sync / Updater"]
  end

  subgraph Surface["Client & Remote Fleet"]
    Desktop["Tauri v2 Desktop App\nTray / Window State / React 19 UI"]
    Remote["Remote Read-Only Nodes\nHMAC Token / Encrypted Sync / 1-Click Upgrade"]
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

| Crate / Directory | Responsibility |
| :--- | :--- |
| `crates/dm-core` | Pure domain models (zero I/O), built-in pricing catalog, peak/long-context pricing, model aliases & path normalization |
| `crates/dm-collect` | Read-only incremental collectors for 8 tools, dynamic container discovery, shared read-only SQLite snapshots & session parsers |
| `crates/dm-store` | `usage.sqlite3` (WAL ledger, V1–V14 migrations, daily/TTFT/speed rollups, desktop-host archive links) and `quota.sqlite3` (accounts, probes, samples & aliases) |
| `crates/dm-server` | Loopback Axum HTTP/SSE server, `AccountIdentity` quota engine, 9-tool MCP/Skills manager, encrypted multi-device sync, RemoteNode, SSH deploy/tunnels, CC Switch bridge & auto-updater |
| `crates/dm-cli` | Single-binary headless `tokenpulse-cli` (web server, daemon, status bar, sync, CC Switch bridge & offline usage queries) |
| `src-tauri/` | Tauri v2 desktop entrypoint, system tray, single-instance lock, native titlebar, window state & headless daemon handoff |
| `frontend/` | React 19 + TypeScript + Tailwind CSS v3 + native SVG charts and two-surface desktop UI |

---

## CLI Quick Reference

```bash
tokenpulse web -p 3847                      # Launch local workbench and open browser
tokenpulse web -p 3847 -d --no-open         # Run headless daemon (~8–20 MB RAM)
tokenpulse status --style json              # Inspect daemon status & today's usage (json/plain/tmux)
tokenpulse stop                             # Gracefully stop the running background daemon
tokenpulse tools                            # Inspect local tool roots & MCP/Skills capabilities
tokenpulse sync status                      # Inspect multi-device summary sync (or `sync run`)
tokenpulse ccswitch status                  # Inspect CC Switch bridge status (or `sync` / `reset`)
tokenpulse usage summary --range 7d         # Query 7-day usage summary offline (or `usage records`)
```

---

## Documentation

Comprehensive Chinese developer documentation updated for **TokenPulse v3.0** is maintained under [`docs/`](docs/README.md):

- [Documentation Index](docs/README.md) · [Feature Overview](docs/features.md) · [Architecture](docs/architecture.md)
- [Frontend Design System](docs/frontend-design-system.md) · [Color Scheme](docs/design-colors.md) · [Engineering Spec](docs/engineering-spec.md)
- [Multi-Device Sync & SSH Remote Deploy](docs/sync.md)
- [Supported Tools](docs/tools.md) · [Pricing & Live Repricing](docs/pricing.md) · [Sessions](docs/sessions.md)
- [Deployment & Packaging](docs/deployment.md) · [Release Process](docs/release.md) · [Development Guide](docs/development.md)
- [Configuration](docs/configuration.md) · [HTTP / SSE API](docs/api.md) · [CLI Reference](docs/cli.md)
- [Privacy & Security](docs/privacy.md) · [Limitations](docs/limitations.md) · [Changelog](CHANGELOG.md)

---

## License

Released under the [MIT License](LICENSE).
