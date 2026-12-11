<div align="center">
  <img src="assets/tokenpulse.svg" width="84" height="84" alt="TokenPulse Logo" />
  <h1>TokenPulse</h1>
  <p>本地优先、隐私优先的 AI 编程工具用量、费用、额度、会话与 MCP/Skills 观测工作台</p>
  <p><a href="README.en.md">English</a> · 简体中文</p>
</div>

---

## 核心特性

- **Rust + Tauri v2 原生架构**：单文件原生后端与轻量桌面客户端，无 Node.js 运行时依赖，启动快、内存占用低，前端静态资源内嵌。
- **多工具统一采集**：支持 Claude Code、Codex、Kimi Code、Cursor、Antigravity、ZCode、dsh、Oh My Pi 的增量账本采集与按设备/工作区归属标注（本机、WSL2 发行版、远端同步设备）。
- **实时用量与费用洞察**：支持多币种（CNY/USD）、自定义价格覆盖与 `models.dev` 价目检索、90 天活动热力图、自适应小时/按日趋势图、逐笔请求日志与缓存命中率分析。
- **官方额度与等效容量测算**：实时查询与后台采样官方额度窗口，展示剩余比例与重置倒计时，并按缓存命中率推算等效容量区间。
- **会话历史与全宽对话预览**：按时间 / 按项目（含设备标识）浏览本机、WSL 与配对设备会话，支持站内搜索、大纲导览与安全 Markdown 渲染。
- **MCP 与 Skills 统一矩阵**：跨 9 款 AI 编程工具一键开关、编辑、连通性探测与目录导入，写入前自动备份并原样保留格式。
- **安全与隐私红线**：仅绑定 `127.0.0.1` 回环地址；写入接口强校验 `Origin`；HTTP GET 永不回传明文密钥；无缝兼容历史 `~/.doramonitor` 数据目录。

## 快速开始

### 前置依赖（仅源码编译时需要）

- Rust `1.85+`（Edition 2024）
- Node.js `22.13+`（仅用于构建 `frontend/dist`）

### Windows

```powershell
# 一键编译并安装到 %LOCALAPPDATA%\TokenPulse\bin（含桌面应用、CLI、开始菜单快捷方式）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Autostart -Start

# 仅启动桌面端（TokenPulse.exe）
.\scripts\start-windows.ps1

# 或双击启动
scripts\start-windows.bat

# 以无窗口 Web 服务模式启动（默认 http://127.0.0.1:3847）
.\scripts\start-windows.ps1 -Mode web -Port 3847 -Background
```

### Linux / WSL2

```bash
# 一键编译安装到 ~/.local/bin/tokenpulse（自动创建兼容软链 doramonitor）并注册 systemd 用户服务
bash scripts/install-linux.sh --with-web --port 3847 --start

# 手动启停 / 状态查询
bash scripts/start-linux.sh -d -p 3847
bash scripts/start-linux.sh status
bash scripts/start-linux.sh stop
```

## 常用 CLI 命令

```bash
tokenpulse                      # 默认启动本地 Web 服务（http://127.0.0.1:3847）
tokenpulse web -p 3848 -d       # 后台启动并监听 3848 端口
tokenpulse status --style plain # 查看运行状态与今日消耗（支持 json / plain / tmux）
tokenpulse stop                 # 优雅停止后台服务
tokenpulse tools                # 离线探测本机 AI 工具与扩展目录
tokenpulse sync status          # 查看多设备同步状态
```

> 历史 Node.js 版本已完整归档于 Git Tag `legacy-node-v1`。数据目录默认保持兼容 `~/.doramonitor`，升级无需手工迁移配置。

## License

MIT — 见 [LICENSE](LICENSE)。
