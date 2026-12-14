# 构建与发布指南

本文面向 TokenPulse 维护者，说明版本发布前门禁、本地打包、GitHub Actions 自动全平台发布与发布后验证流程。

## 1. 发布前质量门禁

发布前确保工作区干净，且已按顺序通过全部门禁：

```bash
# 1. 前端依赖与生产构建（生成 frontend/dist 供 rust-embed 嵌入）
npm --prefix frontend ci
npm --prefix frontend run build
node --experimental-strip-types --test frontend/src/lib/routing.test.ts

# 2. Rust 格式、独立 CLI 检查、Clippy 零警告与全量测试
cargo fmt --all --check
cargo check --locked -p dm-cli
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

同时确认：
- 未将任何本机 `~/.tokenpulse/`、凭据、同步配置、密钥或临时构建产物纳入提交；
- 文档（`README.md`、`README.en.md`、`CHANGELOG.md`、`docs/`）与当前版本一致。

## 2. 本地打包脚本一览

| 平台 | 脚本 | 产物 |
| --- | --- | --- |
| Windows x64 安装向导 | `scripts/build-setup-windows.ps1` | `target/release/TokenPulse-<ver>-x64-setup.exe` |
| Linux Debian/Ubuntu | `scripts/build-deb-linux.sh --desktop` / `--headless` | `tokenpulse_<ver>_amd64.deb`、`tokenpulse_<ver>_amd64-headless.deb` |
| Linux Fedora/RHEL/openSUSE | `scripts/build-rpm-linux.sh --desktop` | `tokenpulse-<ver>-1.x86_64.rpm` |
| 全 Linux 免安装桌面端 | `scripts/build-appimage-linux.sh` | `TokenPulse-<ver>-x86_64.AppImage` |
| 全 Linux 通用压缩包 | `scripts/build-tarball-linux.sh` | `tokenpulse-<ver>-linux-x86_64.tar.gz`、`tokenpulse-<ver>-linux-x86_64-desktop.tar.gz` |

> Release 构建统一启用根 `Cargo.toml` 的 `[profile.release]`（`opt-level = "s"`、`lto = "thin"`、`codegen-units = 1`、`strip = "symbols"`），Windows NSIS 脚本启用 `SetCompressorDictSize 64` 且按安装目录精准停止旧进程。

## 3. 版本号更新与 GitHub Actions 全自动发布

TokenPulse 的版本检查与软件内自更新逻辑位于 `crates/dm-server/src/updater.rs`（主通道查询 `https://api.github.com/repos/DoraJasmine/TokenPulse/releases/latest`，并内置 `releases/latest` 302 重定向零限流兜底与 `SHA256SUMS.txt` 强制校验）。

### 发版步骤

1. 同步更新以下文件中的版本号（`Cargo.lock` 仅更新 6 个 Workspace crate：`dm-cli`、`dm-collect`、`dm-core`、`dm-desktop`、`dm-server`、`dm-store`；前端构建时由 `frontend/vite.config.ts` 直接读取根 `Cargo.toml` 注入 `__TOKENPULSE_VERSION__`，无需手动改动 `desktop.ts`）：
   - `Cargo.toml`、`Cargo.lock`、`src-tauri/tauri.conf.json`
   - `frontend/package.json`、`frontend/package-lock.json`
   - `scripts/installer.nsi`、`scripts/build-setup-windows.ps1`、`scripts/build-deb-linux.sh`、`scripts/build-rpm-linux.sh`、`scripts/build-appimage-linux.sh`、`scripts/build-tarball-linux.sh`
   - `CHANGELOG.md`
2. 重新运行完整前端构建与 §1 全部门禁。
3. 提交、同步 `main`，打 Annotated Tag 并推送：

```bash
git commit -m "release(vX.Y.Z): ..."
git tag -a vX.Y.Z -m "TokenPulse vX.Y.Z"
git push origin main vX.Y.Z
```

4. 推送 `v*` 标签后，`.github/workflows/release.yml` 自动并发执行 3 个 Job：
   - **`Build Windows NSIS setup.exe (x64)`**：构建并上传 `TokenPulse-<ver>-x64-setup.exe`；
   - **`Build Linux Packages (.deb / .rpm / .AppImage / .tar.gz)`**：编译一次桌面端与 CLI，产出并校验 `.deb`（桌面+无头）、`.rpm`、`.AppImage`、`.tar.gz`（无头+桌面）共 6 份 Linux 安装包并上传；
   - **`Publish SHA256SUMS.txt`**：汇总该 Release 全部 7 份产物的官方 SHA-256 摘要，生成并上传 `SHA256SUMS.txt`。
   - 亦支持在 GitHub Actions 页面通过 `workflow_dispatch` 指定 `tag` 单独补建并刷新 `SHA256SUMS.txt`。

## 4. 发布后验证

1. 通过 `gh release view vX.Y.Z` 确认 8 份产物完整（7 个安装包 + `SHA256SUMS.txt`）且非草稿/非预发布。
2. 在本机桌面端打开「设置 → 关于」点击「检查更新 → 立即下载并更新」，验证 SHA-256 校验、静默覆盖与自动重启。
3. 在「设置 → 多设备与远程」确认已连接远端出现版本更新提示，并验证一键更新远端服务成功。
