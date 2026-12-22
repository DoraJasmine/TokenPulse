# 部署与运行

TokenPulse 是原生编译的 Rust + Tauri v2 应用，运行期**不依赖 Node.js、外部数据库或管理员权限**。大多数用户直接从 [GitHub Releases](https://github.com/DoraJasmine/TokenPulse/releases) 下载对应平台安装包即可使用；仅从源码自行编译时需要 Rust 与 Node.js。版本号以根 `Cargo.toml` 为准，本文不写具体版本。

## 1. 直接安装（推荐：GitHub Releases 预编译包）

每次发布均提供全平台安装包与 `SHA256SUMS.txt` 校验清单：

| 平台 / 发行版 | 推荐安装包 | 安装 / 运行方式 |
| --- | --- | --- |
| **Windows 10/11 (x64)** | `TokenPulse-<ver>-x64-setup.exe` | 双击运行 NSIS 安装向导（中 / 英双语，以当前用户权限运行，无需管理员；无历史安装记录且存在 D 盘时默认 `D:\TokenPulse`，否则 `%LOCALAPPDATA%\TokenPulse`）；可勾选「开机自动启动 TokenPulse」；后续可在软件内一键自动更新 |
| **全 Linux 桌面通用**（Arch / CachyOS / Fedora / Ubuntu / NixOS） | `TokenPulse-<ver>-x86_64.AppImage` | `chmod +x TokenPulse-*.AppImage && ./TokenPulse-*.AppImage`（免安装，内置 GUI 与 CLI） |
| **Fedora / RHEL / Rocky / AlmaLinux / openSUSE** | `tokenpulse-<ver>-1.x86_64.rpm`（桌面）/ `tokenpulse-<ver>-1.x86_64-headless.rpm`（无头，仅本地脚本生成） | `sudo dnf install ./tokenpulse-*.rpm`（openSUSE 用 `sudo zypper install`） |
| **Ubuntu / Debian 桌面端** | `tokenpulse_<ver>_amd64.deb` | `sudo apt install ./tokenpulse_*_amd64.deb` |
| **Ubuntu / Debian / WSL2 无头服务端** | `tokenpulse_<ver>_amd64-headless.deb` | `sudo apt install ./tokenpulse_*_amd64-headless.deb` |
| **全 Linux 通用无头 / 桌面压缩包** | `tokenpulse-<ver>-linux-x86_64.tar.gz`<br>`tokenpulse-<ver>-linux-x86_64-desktop.tar.gz` | 解压后执行内置免 `sudo` `sh install.sh` 安装到 `~/.local/bin` |

> Linux 桌面端（`.AppImage` / `.rpm` / `.deb` / `-desktop.tar.gz`）依赖系统 `gtk3` 与 `webkit2gtk-4.1`；纯无头 CLI / Web 服务端零 GUI 依赖。发布工作流固定产出 7 份安装包（Windows `setup.exe`，Linux `.deb` 桌面 + 无头、`.rpm`、`.AppImage`、`.tar.gz` 无头 + 桌面）；macOS 无预编译包。

## 2. 软件内自动更新与远程服务一键升级

- **Windows 桌面端**：更新弹窗默认启用「启动时自动检查更新」（检查间隔 6 小时）；发现新版本后点击顶栏「↑ 新版本」，在弹窗中点击 **「立即下载并更新」**，自动识别系统代理、下载并强制 SHA-256 校验，自动关闭旧实例、静默安装并重新拉起新版 `TokenPulse.exe`。安装包不签名，完整性仅由 SHA-256 摘要保证（见[构建与发布指南](./release.md)）。
- **Linux 用户目录无头部署（`~/.local/bin/tokenpulse`）**：软件内下载通用 `.tar.gz` 并经 SHA-256 校验后原子替换二进制，自动通过 `systemctl --user restart --no-block` 或守护进程拉起新版。
- **Linux 桌面 / 系统包（`.AppImage` / `.rpm` / `.deb`）**：软件内按运行环境匹配安装包、下载并完成 SHA-256 校验后，仅给出可复制的安装命令（`sudo dnf install` / `sudo apt install` / AppImage 替换命令 / 解压后执行 `install.sh`），不自动替换。
- **远程 Linux 设备一键升级**：在「设置 → 多设备与远程」的远程设备列表点击「更新远端」，经 SSH 将本机缓存或新下载的安装包推送并替换远端 `~/.local/bin/tokenpulse`。

## 3. 从桌面端一键部署远程 Linux 服务器（免手动登录）

无需手动 SSH 到服务器安装：打开本机 TokenPulse → **设置 → 多设备与远程 → 添加远程设备 → SSH 一键部署**：

- 填写远程主机、用户名与认证（密钥免密，或临时密码并勾选自动配置免密密钥）；
- 选择 **直连模式**（局域网 / WSL2 / Tailscale）或 **内置 SSH 隧道**（云服务器仅开 `22` 端口）；
- 点击部署后，本机下载（或复用缓存、或使用指定的本地离线包）通用 Linux `.tar.gz` 并经 SSH 推送至远端 `~/.local/bin/tokenpulse`（免 `sudo`；本机下载受限时回退为远端直接下载）、配置随机令牌、优先注册 `systemd --user` 服务（无 systemd 时以后台进程启动），并自动完成配对与首轮 `/api/remote/summary` 汇总同步。

## 4. 从源码构建与安装

### 前置依赖（仅源码编译）

- **Rust**：`1.85+`（Edition 2024）
- **Node.js**：`22.13+`（仅用于构建 `frontend/dist`）

### Windows

```powershell
# 打包标准 Windows NSIS 安装向导（target\release\TokenPulse-<ver>-x64-setup.exe）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-setup-windows.ps1

# 或直接编译安装到 D:\TokenPulse\bin（无 D 盘时回退 %LOCALAPPDATA%\TokenPulse\bin）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Autostart -Start

# 日常启停脚本
.\scripts\start-windows.ps1                          # 启动桌面端
.\scripts\start-windows.ps1 -Mode web -Port 3847 -Background
```

> `install-windows.ps1` 将 `TokenPulse.exe`、`tokenpulse-cli.exe` 及 `tokenpulse.cmd` / `doramonitor.cmd` 安装到安装目录的 `bin` 下（默认 `D:\TokenPulse`，无 D 盘时为 `%LOCALAPPDATA%\TokenPulse`），加入用户 PATH 并创建开始菜单快捷方式；参数为 `-InstallDir`、`-SkipBuild`、`-WithWeb`、`-Autostart`、`-Start`。
>
> 卸载或覆盖安装均**不会删除** `~/.tokenpulse/` 中的用户账本与配置。

### Linux / WSL2

```bash
# 一键源码编译安装到 ~/.local/bin/tokenpulse（附兼容软链 doramonitor）并注册 systemd 用户服务
bash scripts/install-linux.sh --with-web --port 3848 --start

# 分别打包 Linux 各格式安装包（先编译一次，其余脚本可传 --skip-build 复用二进制）
bash scripts/build-deb-linux.sh --desktop
bash scripts/build-deb-linux.sh --headless --skip-build
bash scripts/build-rpm-linux.sh --desktop --skip-build
bash scripts/build-appimage-linux.sh --skip-build
bash scripts/build-tarball-linux.sh --skip-build
```

`install-linux.sh` 参数：`--with-web`（注册 systemd 用户服务）、`--port`、`--start`、`--binary <path>`（安装预编译二进制）、`--skip-build`、`--bin-dir`；各脚本产物名称见[构建与发布指南](./release.md)。

服务管理命令：

```bash
# systemd 用户服务（推荐）
systemctl --user status tokenpulse-web.service
systemctl --user restart tokenpulse-web.service
journalctl --user -u tokenpulse-web.service -n 50 --no-pager

# 无 systemd 环境（容器 / 精简 WSL）
bash scripts/start-linux.sh start -d -p 3848   # 默认不打开浏览器，--open 可开启
bash scripts/start-linux.sh status             # 等同 tokenpulse status --style plain
bash scripts/start-linux.sh stop
bash scripts/start-linux.sh restart
```

systemd 单元由 `install-linux.sh` 写入 `~/.config/systemd/user/tokenpulse-web.service`，执行 `tokenpulse web --port <port> --no-open`，`Restart=on-failure`。

## 5. Windows + WSL2 协同部署建议

1. **Windows 端**：安装运行 `TokenPulse.exe`（回环端口由系统分配，实际地址见 `~/.tokenpulse/server.json`）。
2. **WSL2 端**：运行 `tokenpulse-web.service`（如端口 `3848`）并启用 RemoteNode（默认监听 `127.0.0.1:3849`）；在 WSL2 默认开启 `localhostForwarding` 的环境下，Windows 宿主可直接访问 `http://127.0.0.1:3849` 而无需开放局域网端口；也可直接在 Windows 端用「SSH 一键部署」接入 WSL2。
3. **自动汇入**：在 Windows 端配对 WSL2 后，用量页与请求日志、官方额度、会话详情与 MCP/Skills 全部自动打通，**无需额外配置共享同步目录**（若需离线目录同步，也可在「设置 → 多设备与远程」中让两端指向同一共享目录）。

## 6. 验证与故障排查

- **健康检查**：访问 `http://127.0.0.1:<port>/api/health`（端口以实际启动参数为准），返回 `{ "ok": true, "mode": "single-process", "pid": ... }`；或执行 `tokenpulse status`。
- **RemoteNode 健康检查**：携带 `X-Dora-Session-Token` 访问 `/api/remote/health`，返回 `{ "ok": true, "mode": "remote-read-only", "version": "..." }`。
- **端口被占用**：切换端口启动（如 `-p 3848`），或执行 `tokenpulse stop` 停止既有后台实例。
- **源码修改后页面未生效**：先执行 `npm --prefix frontend run build`，再重新 `cargo build --release`（静态资源在编译期通过 `rust-embed` 嵌入）。
- **页面无法访问**：服务仅绑定 IPv4 回环 `127.0.0.1`，且 `Host` 头必须为 `127.0.0.1:<端口>`，请勿使用 `localhost` 或其他主机名访问（返回 `421 Misdirected Request`）。

## 7. 桌面端行为

- **单实例**：Windows 通过命名互斥量 `Local\TokenPulseSingleInstance` 保证单实例，重复启动时显示并前置既有窗口后退出；其他平台使用数据目录中的 `tokenpulse-desktop.lock` 文件锁。账本另有 `usage.lock`，同一数据目录同时只允许一个进程写入。
- **关闭与退出**：点击窗口关闭按钮仅隐藏到托盘，通过托盘菜单「退出 TokenPulse」才真正退出。托盘菜单提供用量、额度监控、会话历史跳转，立即刷新用量、在浏览器中打开与开机自启动开关。
- **开机自启动注册**：Windows 写入 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 下的 `TokenPulse` 值；macOS 写入 `~/Library/LaunchAgents/io.tokenpulse.app.plist`；Linux 写入 `$XDG_CONFIG_HOME/autostart/tokenpulse.desktop`（默认 `~/.config/autostart/`）。无头服务在 Windows 可用 `scripts/register-autostart.ps1 -Mode web` 注册登录时启动的计划任务 `tokenpulse-web`（失败后每分钟重启），`-Uninstall` 移除。
- **窗口状态**：窗口位置、尺寸与最大化状态持久化到 `~/.tokenpulse/window-state.json`；下次启动时若保存的位置不在任何显示器的可见范围内则居中显示。Windows 下隐藏到托盘 2 秒后挂起 WebView2 以降低内存占用。

## 8. 数据与日志位置

| 路径 | 内容 |
| --- | --- |
| `~/.tokenpulse/usage.sqlite3` | 用量账本（SQLite WAL） |
| `~/.tokenpulse/quota.sqlite3` | 官方额度快照、通道状态、历史归档卡与采样历史独立账本（SQLite WAL 读写分离） |
| `~/.tokenpulse/quota-accounts/` | 旧版历史切换快照归档目录（仅用于向 `quota.sqlite3` 的一次性迁移输入） |
| `~/.tokenpulse/config.json` | 数据目录与数据源路径配置（`TOKENPULSE_CONFIG` 可指向其他路径） |
| `~/.tokenpulse/app-settings.json` | 应用设置（含同步凭据，GET 接口脱敏返回） |
| `~/.tokenpulse/device-id` | 随机安装 ID |
| `~/.tokenpulse/server.json` | 运行中服务的 PID、端口、URL 与启动时间，服务停止后删除 |
| `~/.tokenpulse/status.cache` | `tokenpulse status --style plain` 的最近输出 |
| `~/.tokenpulse/window-state.json` | 桌面窗口几何 |
| `~/.tokenpulse/updates/` | 软件内更新下载的安装包，以及 Windows 更新日志 `last-update.log` |
| `~/.tokenpulse/backups/` | 写入 Kimi `config.toml` 或扩展配置前的备份 |
| `~/.tokenpulse/remote-cache/` | 多设备同步的对端摘要缓存 |

默认数据目录为 `~/.tokenpulse`（首次启动时自动从旧目录 `~/.doramonitor-rewrite` 迁移），可用 `TOKENPULSE_DATA_DIR` 覆盖。服务不写日志文件：前台运行输出到终端，systemd 用户服务经 `journalctl --user -u tokenpulse-web.service` 查看。

## 9. 相关文档

- [CLI 与后台运行](./cli.md)、[构建与发布指南](./release.md)、[隐私与安全](./privacy.md)、[配置说明](./configuration.md)。
