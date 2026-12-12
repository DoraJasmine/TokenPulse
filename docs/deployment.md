# 部署与运行

TokenPulse 是原生编译的 Rust + Tauri v2 应用，运行期**不依赖 Node.js、数据库服务或管理员权限**。仅从源码自行编译时需要 Rust 与 Node.js（用于打包 `frontend/dist`）。

## 1. 环境要求（仅源码编译）

- **Rust**：`1.85+`（Edition 2024），带 `cargo`
- **Node.js**：`22.13+`（仅用于执行 `npm --prefix frontend run build`）
- **Windows 桌面端**：系统自带 WebView2（Windows 10/11 默认已安装）

## 2. Windows 部署与启动

### 2.1 Windows 图形安装向导（`setup.exe`）与一键安装脚本

- **打包标准 `setup.exe`（NSIS 中文向导，免管理员权限）**：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-setup-windows.ps1
```

产物位于 `target\release\TokenPulse-<version>-x64-setup.exe`，安装向导特性：
- 存在 `D:\` 时默认推荐安装到 **`D:\TokenPulse`**，也可在向导中自由选择目录；
- 一并安装 `TokenPulse.exe` 与 `tokenpulse-cli.exe`（含 `tokenpulse.cmd` / `doramonitor.cmd`）；
- 可勾选创建桌面快捷方式、加入用户 `PATH`、开机自动启动，并注册 Windows 标准卸载器（卸载不删除 `~/.doramonitor-rewrite` 用户账本数据）。

- **源码一键编译直装（`scripts/install-windows.ps1`）**：

仓库同时提供 `scripts/install-windows.ps1`，默认检测是否存在 `D:\`，存在时自动安装到 **`D:\TokenPulse\bin`**（否则回退 `%LOCALAPPDATA%\TokenPulse\bin`，也可通过 `-InstallDir` 显式指定）：

```powershell
# 编译前端 + Release 版 TokenPulse.exe / tokenpulse-cli.exe，加入用户 PATH，注册登录自启并启动
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Autostart -Start
```

安装产物：
- `D:\TokenPulse\bin\TokenPulse.exe` — 桌面客户端（带托盘与单实例唤起）
- `D:\TokenPulse\bin\tokenpulse-cli.exe` — 原生 CLI 可执行文件
- `D:\TokenPulse\bin\tokenpulse.cmd` — `tokenpulse` 命令入口
- `D:\TokenPulse\bin\doramonitor.cmd` — 兼容旧习惯的 `doramonitor` 命令入口
- 开始菜单快捷方式 `TokenPulse.lnk`（指向 `D:\TokenPulse\bin\TokenPulse.exe`）

> 升级覆盖安装前，请先右键系统托盘中的 TokenPulse 图标退出正在运行的 `TokenPulse.exe`，否则 Windows 会锁定旧可执行文件。

### 2.2 日常启动与自启脚本

```powershell
# 启动桌面端（默认）
.\scripts\start-windows.ps1

# 或直接双击
scripts\start-windows.bat

# 以无窗口 Web 服务模式后台启动
.\scripts\start-windows.ps1 -Mode web -Port 3847 -Background

# 单独注册或取消登录自启（计划任务 / 启动项）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-autostart.ps1 -InstallDir D:\TokenPulse
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\register-autostart.ps1 -Remove
```

## 3. Linux / WSL2 部署与启动

### 3.1 一键编译安装（推荐）

```bash
# 编译前端与 tokenpulse-cli，安装到 ~/.local/bin/tokenpulse（附兼容软链 doramonitor）
# 并注册 systemd 用户服务 tokenpulse-web.service（默认端口 3847，WSL 可用 3848 避开 Windows 3847）
bash scripts/install-linux.sh --with-web --port 3848 --start
```

脚本特性：
- 无需 `sudo`，安装到 `~/.local/bin/tokenpulse` 并自动创建 `~/.local/bin/doramonitor` 兼容软链。
- 传入 `--with-web` 时自动注册 `~/.config/systemd/user/tokenpulse-web.service`，并自动停用遗留旧版 `doramonitor-web.service` / `doramonitor-daemon.service`。
- 在未启用 systemd 的容器或精简环境中，可直接通过 `scripts/start-linux.sh` 管理后台进程。

### 3.2 打包 Ubuntu / Debian `.deb` 安装包（桌面 GUI + CLI / 无头版）

仓库提供 `scripts/build-deb-linux.sh`，支持直接打包两种 `.deb`：

```bash
# 自动模式：检测到 GTK3/WebKitGTK 开发库则打完整桌面+CLI 版 .deb，否则打轻量无头版 .deb
bash scripts/build-deb-linux.sh

# 显式打包完整桌面版 .deb（含原生 Tauri v2 窗口、系统托盘、菜单图标与 CLI）
# Ubuntu 22.04+ / Debian 12+ 需先装编译依赖：
# sudo apt install -y libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev
bash scripts/build-deb-linux.sh --desktop

# 显式打包轻量无头服务器版 .deb（零 GUI 依赖，含 tokenpulse CLI、内嵌 Web UI 与 systemd 单元）
bash scripts/build-deb-linux.sh --headless

# 安装并自动拉齐运行时依赖
sudo apt install ./target/release/tokenpulse_*.deb
```

### 3.3 服务管理命令

```bash
# 使用 systemd 用户服务（推荐）
systemctl --user status tokenpulse-web.service
systemctl --user restart tokenpulse-web.service
journalctl --user -u tokenpulse-web.service -n 50 --no-pager

# 卸载 systemd 服务
systemctl --user disable --now tokenpulse-web.service
rm -f ~/.config/systemd/user/tokenpulse-web.service
systemctl --user daemon-reload

# 或使用跨环境脚本启停
bash scripts/start-linux.sh -d -p 3848
bash scripts/start-linux.sh status
bash scripts/start-linux.sh stop
```

## 4. Windows + WSL2 协同部署建议

同一台电脑同时使用 Windows 桌面端和 WSL2 开发时，推荐以下标准拓扑：

1. **Windows 端**：运行 `TokenPulse.exe`（本地 Web 端口 `3847`），设备名如 `win-desktop`。
2. **WSL2 端**：运行 `tokenpulse-web.service`（端口 `3848`，避免与 Windows `3847` 在 localhost 转发时冲突），设备名如 `wsl`。
3. **用量汇总同步**：两端均使用 `local` 同步后端指向同一共享目录（如 Windows `D:\TokenPulseSync` 对应 WSL `/mnt/d/TokenPulseSync`），各自保留独立的 `~/.doramonitor-rewrite/device-id`。
4. **跨端实时会话浏览（RemoteNode）**：在 WSL 端开启 RemoteNode（如 `127.0.0.1:3849`）并生成 256-bit 令牌，在 Windows 端「设置 → 同步与跨端互访 → 配对设备」填入 WSL 地址与令牌（或直接粘贴一键配对码）。配对后即可在 Windows 客户端的「会话」页直接切换浏览 WSL 的全部历史对话，无需额外同步原始会话正文。

## 5. 验证与故障排查

- **健康检查**：访问 `http://127.0.0.1:3847/api/health`（WSL 为 `3848`），应返回 `{ "ok": true, ... }`。
- **RemoteNode 健康检查**：访问 `http://127.0.0.1:3849/api/remote/health`，应返回 `{ "ok": true, ... }`。
- **端口被占用**：切换端口启动（如 `-p 3848`），或执行 `tokenpulse stop` 停止既有后台实例。
- **页面资源不是最新**：源码更新后需先执行 `npm --prefix frontend run build`，再重新 `cargo build --release`（前端静态资源在编译期通过 `rust-embed` 嵌入二进制）。
- **某工具未显示**：前往 `/settings?section=tools` 或执行 `tokenpulse tools` 检查真实安装状态与「隐藏工具」开关（隐藏仅作用于 UI 查询，不影响采集）。
- **页面无法访问**：优先访问 `127.0.0.1` 而非可能解析到 IPv6 `::1` 的 `localhost`。
