# 部署与运行

TokenPulse 是原生编译的 Rust + Tauri v2 应用，运行期**不依赖 Node.js、外部数据库或管理员权限**。大多数用户直接从 [GitHub Releases](https://github.com/DoraJasmine/TokenPulse/releases) 下载对应平台安装包即可使用；仅从源码自行编译时需要 Rust 与 Node.js。

## 1. 直接安装（推荐：GitHub Releases 预编译包）

每次发布均提供全平台安装包与 `SHA256SUMS.txt` 校验清单：

| 平台 / 发行版 | 推荐安装包 | 安装 / 运行方式 |
| --- | --- | --- |
| **Windows 10/11 (x64)** | `TokenPulse-<ver>-x64-setup.exe` | 双击运行中文安装向导（免管理员权限，默认推荐 `D:\TokenPulse`）；后续可在软件内一键自动更新 |
| **全 Linux 桌面通用**（Arch / CachyOS / Fedora / Ubuntu / NixOS） | `TokenPulse-<ver>-x86_64.AppImage` | `chmod +x TokenPulse-*.AppImage && ./TokenPulse-*.AppImage`（免安装，内置 GUI 与 CLI） |
| **Fedora / RHEL / Rocky / AlmaLinux / openSUSE** | `tokenpulse-<ver>-1.x86_64.rpm` | `sudo dnf install ./tokenpulse-*.rpm`（openSUSE 用 `sudo zypper install`） |
| **Ubuntu / Debian 桌面端** | `tokenpulse_<ver>_amd64.deb` | `sudo apt install ./tokenpulse_*_amd64.deb` |
| **Ubuntu / Debian / WSL2 无头服务端** | `tokenpulse_<ver>_amd64-headless.deb` | `sudo apt install ./tokenpulse_*_amd64-headless.deb` |
| **全 Linux 通用无头 / 桌面压缩包** | `tokenpulse-<ver>-linux-x86_64.tar.gz`<br>`tokenpulse-<ver>-linux-x86_64-desktop.tar.gz` | 解压后执行内置免 `sudo` `sh install.sh` 安装到 `~/.local/bin` |

> Linux 桌面端（`.AppImage` / `.rpm` / `.deb` / `-desktop.tar.gz`）依赖系统 `gtk3` 与 `webkit2gtk-4.1`；纯无头 CLI / Web 服务端零 GUI 依赖。

## 2. 软件内自动更新与远程服务一键升级

- **Windows 桌面端**：在「设置 → 通用与外观」或「设置 → 关于」点击 **「检查更新 → 立即下载并更新」**，自动识别系统代理、支持断点续传与强制 SHA-256 校验，自动关闭旧实例、静默安装并重新拉起新版 `TokenPulse.exe`。
- **Linux 用户目录无头部署（`~/.local/bin/tokenpulse`）**：软件内下载通用 `.tar.gz` 并经 SHA-256 校验后原子替换二进制，自动通过 `systemctl --user restart --no-block` 或守护进程拉起新版。
- **Linux 桌面 / 系统包（`.AppImage` / `.rpm` / `.deb`）**：软件内自动匹配当前发行版对应安装包、下载并完成 SHA-256 校验，并生成一键可复制的替换/升级命令。
- **远程 Linux 设备一键升级**：本机升级后，「设置 → 多设备与远程」会自动检测已连接远程设备的版本落后状态，支持单台或批量一键免密更新远端服务端。

## 3. 从桌面端一键部署远程 Linux 服务器（免手动登录）

无需手动 SSH 到服务器安装：打开本机 TokenPulse → **设置 → 多设备与远程 → 添加远程设备 → SSH 一键部署**：

- 填写远程主机、用户名与认证（密钥免密，或临时密码并勾选自动配置免密密钥）；
- 选择 **直连模式**（局域网 / WSL2 / Tailscale）或 **内置 SSH 隧道**（云服务器仅开 `22` 端口）；
- 点击部署后，本机自动下载通用 Linux `.tar.gz` 经 SSH 管道推送至远端 `~/.local/bin/tokenpulse`（免 `sudo`；若本机下载受限则自动切换由远端直接下载，也可指定本地离线包）、配置随机令牌、启动 `systemd --user` 或后台服务并自动完成配对与首轮总览同步。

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

服务管理命令：

```bash
# systemd 用户服务（推荐）
systemctl --user status tokenpulse-web.service
systemctl --user restart tokenpulse-web.service
journalctl --user -u tokenpulse-web.service -n 50 --no-pager

# 无 systemd 环境（容器 / 精简 WSL）
bash scripts/start-linux.sh -d -p 3848
bash scripts/start-linux.sh status
bash scripts/start-linux.sh stop
```

## 5. Windows + WSL2 协同部署建议

1. **Windows 端**：安装运行 `TokenPulse.exe`（本地 Web 端口 `3847`）。
2. **WSL2 端**：运行 `tokenpulse-web.service`（端口 `3848`，避开 Windows `3847` 转发冲突），并在 WSL 中启用 RemoteNode（如 `127.0.0.1:3849`）；或直接在 Windows 端用「SSH 一键部署」接入 WSL2。
3. **自动汇入**：在 Windows 端配对 WSL2 后，总览、洞察、请求日志、官方额度、会话详情与 MCP/Skills 全部自动打通，**无需额外配置共享同步目录**（若需离线目录同步，也可在「用量摘要同步」中指向同一共享路径）。

## 6. 验证与故障排查

- **健康检查**：访问 `http://127.0.0.1:3847/api/health`（WSL 为 `3848`），返回 `{ "ok": true, "mode": "single-process", "pid": ... }`。
- **RemoteNode 健康检查**：携带 `X-Dora-Session-Token` 访问 `/api/remote/health`，返回 `{ "ok": true, "mode": "remote-read-only", "version": "..." }`。
- **端口被占用**：切换端口启动（如 `-p 3848`），或执行 `tokenpulse stop` 停止既有后台实例。
- **源码修改后页面未生效**：先执行 `npm --prefix frontend run build`，再重新 `cargo build --release`（静态资源在编译期通过 `rust-embed` 嵌入）。
- **页面无法访问**：优先访问 `127.0.0.1` 而非可能解析到 IPv6 `::1` 的 `localhost`。
