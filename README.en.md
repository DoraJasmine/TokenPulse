<div align="center">

# DoraMonitor

**Local, privacy-first unified dashboard for AI coding usage, session audits, MCP/Skills management, and multi-device sync**

Supports **Windows** & **Linux (including WSL)** · Ships with both a Web UI and a CLI

[![CI](https://github.com/DoraJasmine/DoraMonitor/actions/workflows/ci.yml/badge.svg)](https://github.com/DoraJasmine/DoraMonitor/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/doramonitor.svg?color=366AE5)](https://www.npmjs.com/package/doramonitor)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%2F%20WSL-blue)](#30-second-quickstart)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

**English** · [简体中文](./README.md)

[Highlights](#highlights) · [Features & Tour](#features--visual-tour) · [Supported Tools](#supported-tools-matrix) · [Quickstart](#30-second-quickstart) · [CLI](#cli-reference) · [Privacy](#privacy--security) · [Docs](#documentation)

<br />

<img src="./assets/screenshot.png" alt="DoraMonitor Overview Dashboard" width="100%" />

</div>

---

## Highlights

- **Unified Usage & Cache-Savings Ledger**
  Automatically reads local metadata from Kimi Code, Codex, Claude Code, Antigravity, ZCode, dsh, Oh My Pi, and Grok Build (Cursor) in read-only mode—reporting token breakdowns, cache hit rates, cache savings, and API list-price equivalent cost. Missing or corrupted files in one tool never break the rest.
- **Serverless Multi-Device Sync & CC Switch Bridge**
  Aggregate multiple machines without hosting a central compute server, using a **Local shared directory** (ideal for Windows + WSL on the same machine), **SSH/SCP**, or **WebDAV**:
  - **AES-256-GCM workspace encryption** and **7 granular privacy toggles** (`Standard Sync` / `Strict Privacy` / `Custom`), keeping prompts and source code out of the sync channel;
  - Syncs **sanitized MCP / Skills manifests** and peer workspace 7-day per-request details alongside daily usage, with local backups before applying peer manifests;
  - Idempotent **CC Switch bridge** writes multi-device usage into `cc-switch.db` using monotonic watermarks so you can coexist with or switch from `ccs-ssh-sync` anytime.
- **Session Auditing & 9-App MCP / Skills Hub**
  Browse multi-tool transcripts grouped by workspace with in-session search and automatic secret redaction, and manage global and project-scoped MCP servers & Skills across 9 coding agents from one matrix.

---

## Features & Visual Tour

### 1. Overview Dashboard (`/`)

- **Six Shared Presets**: `Today / Past 24h / 7d / 14d / 30d / All`, synced across Overview and Insights filters, with instant switching between **Cost** and **Tokens**.
- **At-a-Glance Breakdown**: Tool ranking with session counts, stacked/unstacked area charts, token-type summary bar (input, cache read, cache write, output, and cache savings), and merged cross-tool model breakdown.

### 2. Usage Insights & Per-Request Logs (`/usage`)

- **Custom Minute-Level Windows & Multi-Select Filters**: Combine devices, tools, workspaces, and models freely, or pick a custom `[from, to)` range down to the minute with optional *"end time follows now"*.
- **Heatmaps, Trends & Request Logs**: 90-day calendar heatmap paired with per-model or per-tool daily trends (hourly under 48h). Click any day to filter the **Request Log / Tools / Models** tables, inspect per-request tokens, speed (`tok/s`), and TTFT, drill into model history, or export CSV.

<img src="./assets/screenshot-insights.png" alt="DoraMonitor Usage Insights and Request Logs" width="100%" />

### 3. Session Management & Redacted Preview (`/sessions`)

- **Unified Workspace Transcripts**: Groups Kimi Code, Claude Code, Codex, Antigravity, dsh, Oh My Pi, and ZCode sessions by workspace, with optional live read-only switching across paired peers.
- **Safe Previews & Search**: Toggle **Markdown / Raw** views, jump via the conversation outline, and search inside transcripts with match highlighting. Previews strip tool payloads and automatically redact credential-like strings (`[redacted: possible secret content]`); Kimi sessions also support archive, unarchive, and confirmed deletion.

<img src="./assets/screenshot-sessions.png" alt="DoraMonitor Redacted Session Preview" width="100%" />

### 4. Unified MCP & Skills Hub (`/mcp`, `/skills`)

- **9-App Global & Project Matrix**: Toggle MCP servers and Skills across Claude Code, Codex, Gemini CLI, Kimi Code, dsh, Oh My Pi, ZCode, Antigravity, and Grok Build (Cursor) from one matrix (covering both `~/.grok/config.toml` / `~/.grok/{skills,commands}` and `.cursor/`).
- **MCP Probing & Discovery**: Edit `stdio / http / sse` configs, run live JSON-RPC handshake checks, and inspect plugin/project-scoped MCPs.
- **Skills SSOT Library**: Create/edit `SKILL.md`, import from existing folders, choose `symlink / copy / auto` sync methods, and browse or apply sanitized peer manifests safely.

<table>
  <tr>
    <td width="50%"><img src="./assets/screenshot-mcp.png" alt="MCP Multi-App Matrix" /></td>
    <td width="50%"><img src="./assets/screenshot-skills.png" alt="Skills SSOT Matrix" /></td>
  </tr>
</table>

### 5. Multi-Device Sync, Pricing & Settings (`/settings`)

- **Sync & Privacy Center** (`/settings#sync`): Configure Local, WebDAV, or SSH sync with connection status cards, privacy tiers, AES-256-GCM workspace encryption, and one-click cross-device `sessionPeers` pairing.
- **Pricing, Tool Visibility & CC Switch** (`/settings#prices`, `#tools`, `#ccswitch`): Switch USD/CNY display, override prices per model or import from the model catalog, hide tools per `(device, tool)` without stopping collection, and monitor CC Switch bridge writes.

<img src="./assets/screenshot-sync.png" alt="DoraMonitor Multi-Device Sync and Privacy Settings" width="100%" />

---

## Supported Tools Matrix

| Tool | Usage Tracking | Session Browser | MCP & Skills Hub | Multi-Device Sync |
| --- | :---: | :---: | :---: | :---: |
| **Kimi Code** | ✅ | ✅ (read & manage) | ✅ | ✅ |
| **Codex** | ✅ | ✅ | ✅ | ✅ |
| **Claude Code** | ✅ | ✅ | ✅ | ✅ |
| **Antigravity** | ✅ | ✅ | ✅ | ✅ |
| **ZCode** | ✅ | ✅ | ✅ | ✅ |
| **dsh** | ✅ | ✅ | ✅ | ✅ |
| **Oh My Pi (`omp`)** | ✅ | ✅ | ✅ | ✅ |
| **Grok Build (Cursor)** | ✅ (local CLI `usage.json` + reconciled cloud totals) | — | ✅ | ✅ (usage summary) |
| **Gemini CLI** | — | — | ✅ | ✅ (config manifest) |

> Missing tools are reported as unavailable without blocking others. All SQLite databases are opened read-only.

<details>
<summary>Show local data directories and environment variable overrides</summary>

| Tool | Default Data Location | Env Override | Notes |
| --- | --- | --- | --- |
| Kimi Code | `~/.kimi-code/sessions/**/wire.jsonl` | `KIMI_CODE_HOME` | Tokens, cache read/write, fork dedup |
| Codex | `~/.codex/sessions/**` & archived rollouts | `CODEX_HOME` | Tokens, speed, TTFT (`.jsonl` / `.zst`) |
| Claude Code | `~/.claude/projects/**/*.jsonl` | `CLAUDE_CONFIG_DIR` | Tokens, tiered cache creation |
| Antigravity | `~/.gemini/{antigravity,antigravity-cli}/conversations/*.db` | `ANTIGRAVITY_HOME` / `ANTIGRAVITY_CLI_HOME` | Aggregates App, CLI, and WSL distros (`ANTIGRAVITY_INCLUDE_WSL=1`) |
| ZCode | `~/.zcode/cli/db/db.sqlite` | `ZCODE_HOME` | Tokens, joined with `session` workspace |
| dsh | `~/.dsh/sessions/**` | `DSH_HOME` | Tokens, multi-frame zstd, routed models |
| Oh My Pi | `~/.omp/agent/sessions/**` (legacy `~/.pi/agent`) | `PI_CODING_AGENT_DIR` | Tokens per request |
| Grok Build (Cursor) | `%APPDATA%\Cursor` + `~/.grok/agent-host/sessions/*/usage.json` | `CURSOR_HOME` / `GROK_HOME` | Exact CLI splits reconciled against `cursor.com` account totals |

See [Usage statistics & tool sources](./docs/tools.md) and [Configuration](./docs/configuration.md) for full details.

</details>

---

## 30-Second Quickstart

> **Prerequisite**: Node.js **22.13+** (24.x recommended). No database server, Rust toolchain, or admin rights needed.

### Option A: Global npm Install (Recommended)

```bash
npm install -g doramonitor
doramonitor
```

Opens <http://127.0.0.1:3847>. The npm package includes the prebuilt Web UI.

### Option B: One-Command Install & Autostart

Uses only nodejs.org and the public npm registry with zero private defaults; automatically downloads portable Node 22 for your user account if Node 22.13+ is missing.

- **Linux / WSL** (no sudo, registers `doramonitor-web.service` and starts immediately):

  ```bash
  bash scripts/install-linux.sh --with-web --start
  ```

- **Windows PowerShell** (registers hidden logon task `doramonitor-web` and starts immediately):

  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts/install-windows.ps1 -WithWeb -Start
  ```

<details>
<summary>Run from source, Vite dev mode, and Windows fallback scripts</summary>

```bash
git clone https://github.com/DoraJasmine/DoraMonitor.git
cd DoraMonitor
npm run deploy          # Checks Node >=22.13, runs npm ci, builds Web UI
npm start               # Starts dashboard (--skip-install skips npm ci)
```

- Development with hot reload: `npm run dev` (API `:3847` + Vite `:5173`)
- Detached background server: `doramonitor web --background --no-open`
- Windows helpers: double-click `scripts/start-windows.bat`, run `scripts/register-autostart.ps1`, or `npm run deploy -- --background`

See [Deployment & recovery](./docs/deployment.md) before changing bind hosts or ports.

</details>

---

## CLI Reference

```text
doramonitor [web]                 Start the Web dashboard (includes background scheduling)
doramonitor web -d --no-open     Start detached without opening a browser
doramonitor status                Print a one-line usage summary (terminal / tmux friendly)
doramonitor sync                  Trigger a multi-device sync immediately
doramonitor ccswitch sync|status  Write to or inspect the CC Switch bridge
doramonitor tools                 List detected tools and data directories
doramonitor stop                  Stop the local web server on port 3847
doramonitor --help                Show all options
```

In `~/.tmux.conf`, read `~/.doramonitor/status.cache` with `cat` for zero-cost status bars (full flags in [docs/cli.md](./docs/cli.md)).

---

## Privacy & Security

- **Metadata Only**: Collectors never parse codebases, repository files, or provider credentials; session previews read transcripts only when opened and automatically redact secret-like tokens.
- **Loopback by Default**: Binds to `127.0.0.1` with CORS disabled and same-origin checks on mutations.
- **Opt-In Sync & Peer Access**: Multi-device uploads and remote session read-only nodes are off by default; WebDAV passwords and `sessionNode` tokens remain strictly inside `~/.doramonitor/config.json`.
- **Grok Build / Cursor Cloud Exception**: Grok Build CLI sessions read local `usage.json` directly; because the desktop IDE writes no local token logs, its local sign-in token is held in memory only during collection to query cursor.com's official usage API and is never persisted or logged.

```text
Local tool logs / SQLite (read-only) ─▶ Local analytics & SQLite store ─▶ http://127.0.0.1:3847 UI
                                                   │
                                        (optional, opt-in only)
                                                   ▼
                                 Local / SSH / WebDAV shared folder
                         (daily totals + encrypted workspaces + sanitized manifests)
```

See [Privacy & security](./docs/privacy.md) and [Known limitations](./docs/limitations.md).

---

## Documentation

The detailed documentation under [`docs/`](./docs/README.md) is maintained in Simplified Chinese:

| Area | Docs | Covers |
| --- | --- | --- |
| Usage & Sync | [Features](./docs/features.md) · [Multi-device sync](./docs/sync.md) · [Sessions](./docs/sessions.md) | Pages, sync protocol v7, workspace encryption, CC Switch bridge |
| Metrics & Cost | [Tools & data sources](./docs/tools.md) · [Pricing](./docs/pricing.md) · [Limitations](./docs/limitations.md) | Token definitions, dedup rules, CNY ledger, accuracy boundaries |
| Ops & Config | [Configuration](./docs/configuration.md) · [CLI](./docs/cli.md) · [Deployment](./docs/deployment.md) | Config schema, env overrides, autostart services, troubleshooting |
| Internals | [Architecture](./docs/architecture.md) · [HTTP API](./docs/api.md) · [Development](./docs/development.md) · [Release](./docs/release.md) | Module map, endpoints, test gates, adding new tool adapters |

---

## Verify, Contribute & License

```bash
npm test
npm run build
npm pack --dry-run
```

GitHub Actions runs the full suite across Ubuntu/Windows and Node 22/24. See [the development guide](./docs/development.md) for adding tool adapters or API routes.

**License & attribution**: [MIT](./LICENSE). Derived from [kimicode-dashboard](https://github.com/JochenYang/kimicode-dashboard) with substantial architectural refactoring and feature expansion; original Jochen copyright and attribution notices are preserved in [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
