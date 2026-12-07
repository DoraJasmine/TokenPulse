# DoraMonitor

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)
[![Node.js 22.13+](https://img.shields.io/badge/node-%3E%3D22.13-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-blue)](#requirements)

**English** · [简体中文](./README.md)

**Windows and Linux (including WSL) are supported.** DoraMonitor is a local, privacy-first dashboard for AI coding tools. It combines token usage, API-equivalent cost, cache hit rates, quota windows, sessions, and multi-device summaries in one Web UI and CLI.

![DoraMonitor dashboard](./assets/screenshot.png)

## Supported tools

| Tool | Local data source | Usage data |
| --- | --- | --- |
| Kimi Code | `~/.kimi-code/sessions/**/wire.jsonl` | Tokens, cost, 5-hour/weekly quota |
| Codex | `~/.codex/sessions/**` and archived rollouts | Tokens, cost, rate-limit snapshots |
| Claude Code | `~/.claude/projects/**/*.jsonl` | Tokens and cost |
| Oh My Pi (omp) | `~/.omp/agent/sessions/**` (legacy `~/.pi/agent`) | Tokens and cost |
| Antigravity | `~/.gemini/{antigravity,antigravity-cli}/conversations/*.db` (incl. WSL distros) | Tokens and cost |
| ZCode | `~/.zcode/cli/db/db.sqlite` | Tokens, estimated cost |
| dsh | `~/.dsh/sessions/**` | Tokens and cost |
| Cursor | cursor.com account usage API (local Cursor sign-in) | Tokens (account-level daily totals only; Windows) |

Missing tools are reported as unavailable without preventing other tools from loading. SQLite databases are opened read-only. MCP and Skills management covers the tools above plus Gemini CLI (9 apps total).

## Requirements

- Node.js **22.13 or newer** (`node:sqlite` is flag-free from 22.13/23.4); Node.js **24.x** recommended; native zstd on 22.5+.
- Older Node versions are unsupported; compressed transcripts use the bundled pure-JS `fzstd` fallback.
- No database server, Rust toolchain, or administrator account is required.

## Install and run

```bash
npm install -g doramonitor
doramonitor
```

Open <http://127.0.0.1:3847>. The npm package includes the prebuilt Web UI, so a frontend build is not required after installation.

From source:

```bash
git clone https://github.com/DoraJasmine/DoraMonitor.git
cd DoraMonitor
npm run deploy
npm start
```

`npm run deploy` checks Node, installs the locked dependencies, and builds the Web UI. Use `npm run deploy -- --background` to deploy and start detached, or `--skip-install` to rebuild without reinstalling. For development with Vite hot reload, run `npm run dev`.

## One-command install, background and startup

On Linux (including WSL), the user-level installer needs no sudo. `--with-web` registers systemd user services and `--start` starts them immediately:

```bash
bash scripts/install-linux.sh --with-web --start
```

On Windows, the PowerShell installer registers hidden logon tasks and starts the dashboard:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/install-windows.ps1 -WithWeb -Start
```

Both installers use only nodejs.org and the public npm registry, contain no private sync configuration, and can install Node.js when it is missing. If `doramonitor` is not found after installation, open a new terminal; on Windows you can also run `doramonitor.cmd` explicitly.

For an existing installation, start the background web server (collect and sync run inside the same process via a worker thread):

```bash
doramonitor web --background --no-open
```

Windows also provides `scripts/start-windows.bat` to register and start the single `doramonitor-web` scheduled task, and `scripts/register-autostart.ps1` for logon startup. On Linux, the systemd user unit is `doramonitor-web.service`.

See [deployment and recovery](./docs/deployment.md) before exposing or changing the listening address. The default is loopback only.

## CLI

```text
doramonitor [web]                 Start the Web dashboard (with in-process collect & sync worker)
doramonitor web -d --no-open     Start in the background without opening a browser
doramonitor status                Print a one-line usage summary
doramonitor sync                  Synchronize once
doramonitor ccswitch sync|status  Bridge multi-device usage into CC Switch
doramonitor tools                 List detected tools and data directories
doramonitor stop                  Stop the local web server
doramonitor --help                Show all options
```

## Features

- **Single-process & live updates**: HTTP and background scheduling (collection, sync, quota sampling, session warmup, CC Switch bridge) run in one process; SSE (`/api/events`) pushes updates live to the UI, paired with SQLite query LRU caching and Keep-Alive tab mounting for instant navigation and automatic request/usage refreshes.
- **Overview homepage** (T3 Code style): six time ranges **today / past 24h / 7d / 14d / 30d / all** (shared cross-page filters with Insights), cost/token/limits metrics, per-tool ranking (brand icons + cache hit rates), stacked area chart, cache savings, and tokens-by-type bar.
- **Insights**: multi-select tool/device/workspace/model (searchable comboboxes); **custom time range** (start/end date + time to the minute, month calendar, "end time follows now"); heatmap + daily trend (by model or by tool); click a day to filter request/tool/model tables; model-row drill-down and CSV export.
- **Chart window capped at 90 local calendar days**: on “all”, heat/trend show the latest 90 days; KPIs, tables, and overview totals stay full-history.
- **Sessions, MCP & Skills**: `/sessions` groups multi-tool transcripts by workspace with secret-redacting previews; `/mcp` and `/skills` manage global/project MCP configs and Skills across 9 apps with live JSON-RPC probing and sanitized manifest sync.
- Input, output, cache-read, and cache-write tokens with per-model cache hit rates.
- Official-price links, custom prices, USD/CNY display, and a single internal CNY ledger.
- Kimi/Codex/Antigravity quota windows with per-account home visibility and clearly marked equivalent-capacity estimates; Kimi quota supports Console API keys (`sk-kimi-...`).
- Unified `/settings` page covering pricing, tool visibility (`hiddenTools`), SSH/WebDAV/local-directory sync (AES-256-GCM workspace encryption and 7 privacy toggles), and CC Switch multi-device bridging.

Equivalent capacity and API-price costs are estimates, not vendor bills or guaranteed subscription limits.

## Privacy

DoraMonitor reads usage metadata, not prompts, replies, source code, or provider credentials. The server binds to `127.0.0.1` by default and does not enable CORS. Multi-device upload is off until explicitly configured. The one exception is Cursor: it stores no local usage, so its local session token is decrypted and sent only to cursor.com's official dashboard API (the token lives in collector memory only and is never persisted or logged). See [Privacy & security](./docs/privacy.md).

## Documentation

- [Documentation index](./docs/README.md)
- [Features and calculations](./docs/features.md)
- [Architecture](./docs/architecture.md)
- [Usage statistics and tool data sources](./docs/tools.md)
- [Configuration](./docs/configuration.md)
- [Pricing and price tables](./docs/pricing.md)
- [Quota estimation](./docs/quota-capacity-estimation.md)
- [Known limitations](./docs/limitations.md)
- [Deployment](./docs/deployment.md)
- [npm release checklist](./docs/release.md)
- [Development](./docs/development.md)

## Verify and contribute

```bash
npm test
npm run build
npm pack --dry-run
```

CI runs the same checks on Ubuntu and Windows with Node 22 and 24. See [the development guide](./docs/development.md) for tool-adapter conventions.

## License and attribution

MIT. DoraMonitor is derived from [kimicode-dashboard](https://github.com/JochenYang/kimicode-dashboard), with substantial changes. The original Jochen copyright and MIT license are retained; DoraMonitor's copyright and attribution details are in [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
