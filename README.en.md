<div align="center">
  <img src="assets/tokenpulse.svg" width="84" height="84" alt="TokenPulse Logo" />
  <h1>TokenPulse</h1>
  <p>Local, privacy-first AI coding usage, cost, quota, session &amp; MCP/Skills workbench</p>
  <p>English · <a href="README.md">简体中文</a> · <a href="docs/README.md">Documentation (ZH)</a></p>
</div>

---

## Highlights

- **Native Rust 2024 + Tauri v2**: Single native backend (`dm-server` / `tokenpulse-cli`) and lightweight tray-enabled desktop app (`TokenPulse.exe`) with embedded React 19 UI — zero Node.js runtime dependency.
- **8-Tool Incremental Ledger & Device Attribution**: Incremental SQLite ledger (`usage.sqlite3`) across Claude Code, Codex, Kimi Code, Grok Build (Cursor), Antigravity, ZCode, dsh, and Oh My Pi, with per-workspace and per-session device badges (local host, WSL2 distros, synced peers).
- **Usage, Cost & Cache Analytics**: Unified internal CNY ledger with CNY/USD display toggle, custom rate overrides, model display aliases, `models.dev` price lookup, 90-day activity heatmap, adaptive hourly/daily charts, and request-level logs.
- **Official Quota & Capacity Estimation**: Live polling and background sampling for Kimi, Codex, and Antigravity quota windows, remaining progress & reset countdowns, plus cache-hit-aware (85%/90%/95%/98%) capacity estimation and manual calibration.
- **Sessions Hub & Cross-Device RemoteNode**: Browse sessions by workspace or time across local and paired peer devices (such as Windows browsing WSL2 sessions live), with full-width reader, in-session search/outline, sanitized Markdown rendering, and Kimi archive/restore/delete actions.
- **Unified 9-Tool MCP & Skills Matrix**: Manage global and project-level MCP servers and Skills across 9 AI coding tools with toggle, JSON-RPC/HTTP health probing, local skill import, manifest preview, and automatic pre-write backups.
- **5-Section Settings Hub**: Configure General & Display, Pricing & Aliases, Tools & WSL, Multi-Device Sync & RemoteNode, and Kimi `config.toml` / CC Switch Bridge from `/settings`.
- **Privacy & Safety First**: Loopback-only (`127.0.0.1`) HTTP binding, strict `Origin` verification on mutating endpoints, zero plaintext secrets returned over HTTP GET, and backward compatibility with `~/.doramonitor` device IDs and `doramonitor` CLI shims.

## Quick Start

### Prerequisites (when building from source)

- Rust `1.85+` (Edition 2024)
- Node.js `22.13+` (only required to build `frontend/dist`)

### Windows

```powershell
# Build standard Windows NSIS setup installer (target\release\TokenPulse-2.8.10-x64-setup.exe)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-setup-windows.ps1

# Or directly build & install TokenPulse.exe + tokenpulse-cli.exe (defaults to D:\TokenPulse\bin when D:\ exists)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Autostart -Start

# Launch Desktop app
.\scripts\start-windows.ps1

# Launch headless Web server (default http://127.0.0.1:3847)
.\scripts\start-windows.ps1 -Mode web -Port 3847 -Background
```

### Linux / WSL2

```bash
# Build & install to ~/.local/bin/tokenpulse (with legacy `doramonitor` symlink) + systemd user service
bash scripts/install-linux.sh --with-web --port 3847 --start

# Or build a Debian/Ubuntu .deb package (--auto / --desktop / --headless)
bash scripts/build-deb-linux.sh

# Manage foreground or background daemon
bash scripts/start-linux.sh -d -p 3847
bash scripts/start-linux.sh status
bash scripts/start-linux.sh stop
```

## Common CLI Commands

```bash
tokenpulse                      # Start local Web UI (http://127.0.0.1:3847)
tokenpulse web -p 3848 -d       # Start background daemon on port 3848
tokenpulse status               # Show JSON health & ledger diagnostics
tokenpulse status --style plain # One-line summary (also supports --style tmux)
tokenpulse stop                 # Gracefully stop the running background server
tokenpulse tools                # Inspect local AI tool roots offline
tokenpulse sync status          # Inspect multi-device sync status & cached peers
tokenpulse sync run             # Queue an immediate multi-device sync
tokenpulse ccswitch status      # Inspect CC Switch bridge status & watermarks
tokenpulse usage summary --range 7d   # Query local SQLite ledger offline as JSON
```

## Documentation

Full documentation lives in [`docs/README.md`](docs/README.md) (in Chinese):

- Architecture & Colors: [architecture.md](docs/architecture.md), [design-colors.md](docs/design-colors.md)
- Features, Tools, Pricing & Quota: [features.md](docs/features.md), [tools.md](docs/tools.md), [pricing.md](docs/pricing.md), [quota-capacity-estimation.md](docs/quota-capacity-estimation.md)
- Sessions, Sync & Configuration: [sessions.md](docs/sessions.md), [sync.md](docs/sync.md), [configuration.md](docs/configuration.md)
- CLI, Deployment, API & Development: [cli.md](docs/cli.md), [deployment.md](docs/deployment.md), [api.md](docs/api.md), [development.md](docs/development.md), [release.md](docs/release.md)
- Privacy, Terminology & Limitations: [privacy.md](docs/privacy.md), [terminology.md](docs/terminology.md), [limitations.md](docs/limitations.md)

> The previous Node.js implementation (DoraMonitor v1) is archived under Git tag `legacy-node-v1`. TokenPulse stores its native ledger and settings in `~/.tokenpulse/` (automatically migrating legacy `~/.doramonitor-rewrite/` on startup) while preserving compatibility with legacy `~/.doramonitor/` device IDs and CLI shims.

## License

MIT — see [LICENSE](LICENSE).
