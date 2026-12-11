# 构建与发布指南

本文面向 TokenPulse 维护者，说明版本发布前门禁、本地 Release 构建、GitHub Release 创建与发布后验证流程。

> 历史说明：旧版 Node.js 项目的 npm 发布链路已随 `legacy-node-v1` 标签归档；当前 TokenPulse 采用原生 Rust + Tauri v2 构建与 GitHub Releases 分发。

## 1. 发布前质量门禁

发布前确保工作区干净，且已按顺序通过全部门禁：

```bash
# 1. 前端依赖与生产构建（生成 frontend/dist 供 rust-embed 嵌入）
npm --prefix frontend ci
npm --prefix frontend run build
node --test frontend/src/lib/routing.test.ts

# 2. Rust 格式、Lint 与全量测试
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

同时确认：
- 未将任何本机 `~/.doramonitor-rewrite/`、凭据、同步配置、密钥或临时构建产物纳入提交；
- 文档（`README.md`、`README.en.md`、`docs/`）与当前版本功能、CLI、API 一致。

## 2. 本地 Release 编译验证

### Windows（桌面端 + CLI）

```powershell
# 完整编译前端、TokenPulse.exe 与 tokenpulse-cli.exe，并安装验证
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -InstallDir D:\TokenPulse
```

关键产物：
- `target\release\TokenPulse.exe`
- `target\release\tokenpulse-cli.exe`

### Linux / WSL2（CLI + 内嵌 Web 服务）

```bash
# 编译前端与 tokenpulse-cli，安装到 ~/.local/bin/tokenpulse 并重启服务
bash scripts/install-linux.sh --with-web --port 3848 --start
```

验证项：
- Linux 平台编译 **0 警告**；
- `tokenpulse --version`、`tokenpulse tools`、`tokenpulse status` 正常返回；
- `http://127.0.0.1:3848/api/health` 返回 `ok: true`；若启用了 RemoteNode，`http://127.0.0.1:3849/api/remote/health` 同步保持健康。

## 3. 版本号与 GitHub Release

TokenPulse 内置的版本探测接口（`GET /api/version-check`，详见 `crates/dm-server/src/ops.rs`）以只读方式查询：

```text
https://api.github.com/repos/DoraJasmine/TokenPulse/releases/latest
```

发版步骤：

1. 更新 `Cargo.toml` 中 `[workspace.package].version`（`dm-core`、`dm-collect`、`dm-store`、`dm-server`、`dm-cli`、`src-tauri` 统一继承 Workspace 版本）及 `src-tauri/tauri.conf.json` 中的 `version`。
2. 重新执行完整门禁（见 §1）并确认 `Cargo.lock` 同步更新。
3. 提交版本提交并推送到 `main`：

```bash
git add Cargo.toml Cargo.lock src-tauri/tauri.conf.json
git commit -m "chore: release vX.Y.Z"
git push origin main
```

4. 打 Annotated Tag 并创建正式（非草稿、非预发布）GitHub Release：

```bash
git tag -a vX.Y.Z -m "TokenPulse vX.Y.Z"
git push origin vX.Y.Z
gh release create vX.Y.Z --title "TokenPulse vX.Y.Z" --notes "本次变更摘要"
```

## 4. 发布后验证

1. 在运行中的实例上请求 `GET /api/version-check?force=1`，核对返回中的 `latestVersion` 与发布说明链接指向 `https://github.com/DoraJasmine/TokenPulse/releases/latest`。
2. 在干净环境执行 Windows 与 Linux/WSL 安装脚本，确认 CLI 别名（`tokenpulse` / `doramonitor`）、桌面端图标与托盘提示均正常。
