<div align="center">

<img src="assets/tokenpulse.svg" alt="TokenPulse Logo" width="84" height="84" />

<h1>TokenPulse</h1>

<p>
  <strong>All-in-One Local Workbench for AI Coding Usage, Official Quotas, Sessions &amp; Extensions</strong><br />
  Unify your Claude Code, Codex, Kimi Code, Antigravity, and other AI coding tools across your desktop, WSL, and remote servers in one fast, private native app.
</p>

<p>
  <a href="https://github.com/DoraJasmine/TokenPulse/releases/latest">
    <img src="https://img.shields.io/github/v/release/DoraJasmine/TokenPulse?style=flat-square&color=2563eb&label=Release" alt="Latest Release" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-10b981?style=flat-square" alt="MIT License" />
  </a>
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20Linux%20%7C%20WSL-6366f1?style=flat-square" alt="Platforms" />
</p>

<p>
  <a href="README.md">简体中文</a> · <strong>English</strong>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#highlights">Highlights</a> ·
  <a href="#visual-tour">Visual Tour</a> ·
  <a href="#supported-tools">Supported Tools</a> ·
  <a href="#download--install">Download</a> ·
  <a href="#cli--development">CLI &amp; Dev</a>
</p>

<br />

<img src="assets/screenshots/usage.png" alt="TokenPulse Usage Workbench" width="100%" />

</div>

---

## Highlights

Working across multiple AI coding tools and machines — desktop, WSL, and remote Linux servers — scatters your usage, costs, quota limits, session history, and MCP / Skills configs. TokenPulse brings everything together into one lightweight native desktop app:

- **Unified Usage & Accurate Cost Tracking**: Automatically reads local logs from 8 AI coding tools to track tokens, cache hit rate, estimated cost, time-to-first-token (TTFT), and output speed. Update custom pricing, FX rates, or model aliases anytime and historical costs recalculate instantly.
- **Live Official Quotas**: Monitor remaining quota windows, reset countdowns, and plan tiers for Codex (including reset credits & expiry reminders, 5h / weekly), Kimi Code (5h / monthly), and Antigravity (5h / weekly) — automatically merging the same account across devices while keeping separate accounts isolated. A plan used through both a CLI tool and omp gets a single card that keeps the newer reading. ZCode's plan balance is shown with its used and total amounts and when it runs out.
- **One-Click Multi-Device Pairing**: Built-in sudo-free SSH deployment and encrypted tunnels connect WSL, remote Linux servers, and remote Windows machines effortlessly, with per-device sync & visibility toggles and 1-click remote upgrades.
- **Cross-Device Sessions Hub**: Search sessions across all machines by workspace, tool, device, or archive status, read sanitized full transcripts, and copy native resume commands (`claude --resume`, `codex resume`, etc.) in one click.
- **9-Tool Read-Only MCP & Skills Inventory**: Browse global and project-level MCP servers and shared Skills across 9 tools in one compact list, inspect per-tool config differences and `SKILL.md` previews without modifying local files or exposing plaintext secrets.
- **Fast, Native & Private**: Zero extra runtime required, low-memory system tray residency, local-only processing with no code or prompt uploads and no plaintext secrets exposed to the UI.

---

## Supported Tools

| Tool | Usage & Cost | Live Official Quota | Session Browser & Resume | MCP Manager | Skills Manager |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Claude Code** | ✅ | — | ✅ | ✅ (Global + Project) | ✅ |
| **Codex (OpenAI)** | ✅ | ✅ (5h / Weekly + Reset Credits) | ✅ | ✅ | ✅ |
| **Kimi Code** | ✅ | ✅ (5h / Monthly) | ✅ | ✅ | ✅ |
| **Antigravity** | ✅ | ✅ (5h / Weekly) | ✅ | ✅ | ✅ |
| **Oh My Pi (omp)** | ✅ | ✅ (accounts used through it) | ✅ | ✅ | ✅ |
| **ZCode** | ✅ | ✅ (plan balance) | ✅ | ✅ | ✅ |
| **dsh** | ✅ | ✅ (DeepSeek balance) | ✅ | ✅ | ✅ |
| **Grok Build / Cursor** | ✅ | — | — | ✅ (Global + Project) | ✅ |
| **Gemini CLI** | — | — | — | ✅ | ✅ |

> On Windows, TokenPulse automatically discovers WSL tool logs and skips WSL instances already paired as a remote node to avoid double-counting.
>
> omp has no plan of its own. It records the quota of the accounts used through it: readings for Kimi Code, Codex and Google AI accounts are merged with the official quota by account, keeping the newer reading when the same account also has an official one on this machine.
>
> ZCode's quota comes from the plan balance it logs itself. TokenPulse reads the last day of that log and does not call the endpoint that needs a login token.
>
> dsh's quota card is the balance of the DeepSeek account its stored API key belongs to. TokenPulse asks DeepSeek for that balance with the key; requests dsh sends through other channels are not part of the card.

---

## Visual Tour

### 1. Usage Trends, Request Logs & Workspace Breakdown
The top fold summarizes key metrics, per-tool and per-model leaderboards (with cache hit rate), a 90-day activity heatmap (click any day to filter the whole page), and official quota consumption. Scroll down for hourly/daily trend charts, request logs with device labels and reasoning effort badges, workspace breakdowns, and CSV export.

<img src="assets/screenshots/usage-details.png" alt="TokenPulse Usage Trends and Request Logs" width="100%" />

### 2. Multi-Device Live Quotas
See remaining official quotas across all devices alongside a sticky **Upcoming Resets** timeline, plan badges, Codex reset credits with expiry popovers, retained historical accounts, and collapsible per-card trend charts.

<img src="assets/screenshots/quota.png" alt="TokenPulse Live Quotas" width="100%" />

### 3. Multi-Device & One-Click Remote Setup
Pick a host from `~/.ssh/config` or enter SSH details under **Settings → Devices & Remote** to deploy sudo-free with managed encrypted tunnels, aggregate remote usage/quotas/sessions in real time, and upgrade outdated remote nodes in one click.

<img src="assets/screenshots/sync.png" alt="TokenPulse Multi-Device Sync and Remote Upgrade" width="100%" />

### 4. Cross-Device Sessions Hub
Browse local and remote sessions grouped by workspace with `Token` totals, synced desktop archive status, and collapsible subagent threads. Open any session for a sanitized transcript reader or copy its native resume command in one click.

<img src="assets/screenshots/sessions.png" alt="TokenPulse Cross-Device Sessions Hub" width="100%" />

### 5. Read-Only MCP & Skills Inventory
Inspect MCP servers and Skills across 9 tools in one compact read-only list under **Extensions**: each row displays only configured/installed tool chips (with muted disabled markers and full lists in hover cards), opening per-tool config details or read-only `SKILL.md` previews without modifying local files.

<table>
  <tr>
    <td width="50%">
      <img src="assets/screenshots/mcp.png" alt="Read-only MCP inventory" width="100%" />
      <p align="center"><sub>Global &amp; Project Read-Only MCP Inventory &amp; Details</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshots/skills.png" alt="Read-only Skills inventory" width="100%" />
      <p align="center"><sub>Cross-Tool Skills Inventory &amp; Read-Only Previews</sub></p>
    </td>
  </tr>
</table>

### 6. Native Desktop Experience & In-App Updates
Includes light/dark themes, bilingual UI, collapsible sidebar, `Ctrl+K` Command Palette, system tray residency, and a built-in auto-updater with package integrity verification.

<img src="assets/screenshots/about.png" alt="TokenPulse About and In-App Updater" width="100%" />

---

## Download & Install

Grab the prebuilt package for your platform from [GitHub Releases](https://github.com/DoraJasmine/TokenPulse/releases/latest) (every release includes verified `SHA256SUMS.txt`):

| Platform | Package | Notes |
| :--- | :--- | :--- |
| **Windows (x64)** | `TokenPulse-<ver>-x64-setup.exe` | Native desktop installer with silent in-app updates & optional autostart |
| **Linux Desktop (Universal x64)** | `TokenPulse-<ver>-x86_64.AppImage` | Portable AppImage for major Linux distros |
| **Ubuntu / Debian Desktop** | `tokenpulse_<ver>_amd64.deb` | Native DEB desktop package |
| **Fedora / RHEL / openSUSE** | `tokenpulse-<ver>-1.x86_64.rpm` | Native RPM desktop package |
| **Linux Server / WSL (Headless)** | `tokenpulse_<ver>_amd64-headless.deb` or `tokenpulse-<ver>-linux-x86_64.tar.gz` | Lightweight background daemon (or deploy directly via SSH from the desktop app) |

### Quick Commands

```bash
# Linux AppImage
chmod +x TokenPulse-*.AppImage
./TokenPulse-*.AppImage

# Ubuntu / Debian Desktop
sudo apt install ./tokenpulse_*_amd64.deb

# Fedora / RHEL Desktop
sudo dnf install ./tokenpulse-*-1.x86_64.rpm

# Headless Linux Server (tar.gz)
tar -xzf tokenpulse-*-linux-x86_64.tar.gz
./tokenpulse web -p 3847 --no-open
```

### Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl+K` | Open Command Palette |
| `Ctrl+1` – `Ctrl+5` | Switch between Usage / Quota / Sessions / MCP / Skills |
| `Ctrl+,` | Open Settings |
| `Ctrl+R` / `F5` | Refresh data |
| `Ctrl+B` / `Alt+←` / `Alt+→` | Toggle sidebar / navigate back & forward |

---

## CLI & Development

### Common CLI Commands

Alongside the desktop app, TokenPulse ships a single-binary headless CLI for servers, WSL, and terminal status bars:

```bash
tokenpulse web -p 3847                      # Start local web UI
tokenpulse web -p 3847 -d --no-open         # Run headless in background
tokenpulse status --style json              # Show daemon status & today's stats (json / plain / tmux)
tokenpulse stop                             # Stop background daemon
tokenpulse tools                            # Inspect detected tools and extension roots
tokenpulse sync status                      # Inspect multi-device sync (`sync run` to sync now)
tokenpulse ccswitch status                  # Inspect CC Switch bridge (`sync` / `reset`)
tokenpulse usage summary --range 7d         # Query 7-day summary offline
```

### Build from Source

Prerequisites: Rust 1.85+, Node.js 22.13+ (build-time only; zero runtime Node.js dependency).

```bash
git clone https://github.com/DoraJasmine/TokenPulse.git
cd TokenPulse

# 1. Build frontend assets
npm --prefix frontend ci
npm --prefix frontend run build

# 2. Run headless server (http://127.0.0.1:3847)
cargo run --release --locked -p dm-cli -- web -p 3847

# 3. Or build the desktop app
cargo build --release --locked -p dm-desktop --bin TokenPulse
```

### Documentation

Detailed documentation (in Chinese) covering configuration, CLI flags, multi-device deployment, HTTP APIs, and architecture is maintained in [`docs/`](docs/README.md):

- [Documentation Index](docs/README.md) · [Features](docs/features.md) · [Multi-Device Sync & Deploy](docs/sync.md)
- [Supported Tools](docs/tools.md) · [Pricing](docs/pricing.md) · [Sessions](docs/sessions.md)
- [Configuration](docs/configuration.md) · [CLI Reference](docs/cli.md) · [HTTP API](docs/api.md)
- [Architecture](docs/architecture.md) · [Development Guide](docs/development.md) · [Frontend Design System](docs/frontend-design-system.md)
- [Privacy & Security](docs/privacy.md) · [Changelog](CHANGELOG.md)

---

## License

Released under the [MIT License](LICENSE).
