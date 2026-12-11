<div align="center">
  <img src="assets/tokenpulse.svg" width="84" height="84" alt="TokenPulse Logo" />
  <h1>TokenPulse</h1>
  <p>Local, privacy-first AI coding usage, cost, quota, session &amp; MCP/Skills workbench</p>
  <p>English · <a href="README.md">简体中文</a></p>
</div>

---

## Highlights

- **Native Rust + Tauri v2**: Single native backend and lightweight desktop app with embedded React 19 UI — zero Node.js runtime dependency.
- **Multi-Tool Ledger & Device Attribution**: Incremental collection across Claude Code, Codex, Kimi Code, Cursor, Antigravity, ZCode, dsh, and Oh My Pi, with per-workspace device badges (local, WSL2 distros, synced peers).
- **Usage & Cost Insights**: CNY/USD pricing, custom rate overrides, `models.dev` price lookup, 90-day activity heatmap, adaptive hourly/daily charts, and request-level logs.
- **Official Quota & Capacity Estimation**: Live quota windows, remaining progress & reset countdowns, background sampling, and cache-aware capacity estimation.
- **Sessions & Extensions Hub**: Full-width transcript reader with in-session search/outline, plus a unified 9-tool MCP & Skills matrix with atomic backups and connectivity probing.
- **Privacy & Safety First**: Loopback-only (`127.0.0.1`) binding, strict `Origin` verification on mutating endpoints, zero plaintext secrets returned over HTTP GET, and seamless backward compatibility with existing `~/.doramonitor` data directories.

## Quick Start

### Windows

```powershell
# Build & install TokenPulse.exe + tokenpulse-cli.exe (defaults to D:\TokenPulse\bin when D:\ exists; override with -InstallDir)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Autostart -Start

# Launch Desktop app
.\scripts\start-windows.ps1

# Launch headless Web server
.\scripts\start-windows.ps1 -Mode web -Port 3847 -Background
```

### Linux / WSL2

```bash
# Build & install to ~/.local/bin/tokenpulse (with legacy `doramonitor` symlink) + systemd user service
bash scripts/install-linux.sh --with-web --port 3847 --start

# Manage service / foreground or background daemon
bash scripts/start-linux.sh -d -p 3847
bash scripts/start-linux.sh status
bash scripts/start-linux.sh stop
```

> The previous Node.js implementation is archived under Git tag `legacy-node-v1`. Existing `~/.doramonitor` configurations and ledgers continue to work seamlessly.

## License

MIT — see [LICENSE](LICENSE).
