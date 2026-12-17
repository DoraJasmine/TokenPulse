# 构建与发布指南

本文面向 TokenPulse 维护者，说明版本发布前门禁、本地打包、GitHub Actions 自动全平台发布与发布后验证流程。

## 1. 发布前质量门禁

发布前确保工作区干净，且已按顺序通过全部门禁：

```bash
# 1. 前端依赖与生产构建（生成 frontend/dist 供 rust-embed 嵌入）
npm --prefix frontend ci
npm --prefix frontend run build
node --experimental-strip-types --test frontend/src/lib/routing.test.ts

# 2. Rust 格式、独立 CLI 编译、Clippy 零警告与全量测试（与 ci.yml 一致）
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --locked -p dm-cli
```

同时确认：
- 未将任何本机 `~/.tokenpulse/`、凭据、同步配置、密钥或临时构建产物纳入提交；
- 文档（`README.md`、`README.en.md`、`CHANGELOG.md`、`docs/`）与当前版本一致。
- `CHANGELOG.md` 中存在形如 `## [X.Y.Z]` 的章节，发布工作流会据此同步 Release Notes。

## 2. 本地打包脚本一览

| 平台 | 脚本 | 产物 |
| --- | --- | --- |
| Windows x64 安装向导 | `scripts/build-setup-windows.ps1` | `target/release/TokenPulse-<ver>-x64-setup.exe` |
| Linux Debian/Ubuntu | `scripts/build-deb-linux.sh --desktop` / `--headless` | `tokenpulse_<ver>_amd64.deb`、`tokenpulse_<ver>_amd64-headless.deb` |
| Linux Fedora/RHEL/openSUSE | `scripts/build-rpm-linux.sh --desktop` / `--headless` | `tokenpulse-<ver>-1.x86_64.rpm`、`tokenpulse-<ver>-1.x86_64-headless.rpm` |
| 全 Linux 免安装桌面端 | `scripts/build-appimage-linux.sh` | `TokenPulse-<ver>-x86_64.AppImage` |
| 全 Linux 通用压缩包 | `scripts/build-tarball-linux.sh` | `tokenpulse-<ver>-linux-x86_64.tar.gz`、`tokenpulse-<ver>-linux-x86_64-desktop.tar.gz` |

> 所有 Linux 打包脚本与 `build-setup-windows.ps1` 均直接读取根 `Cargo.toml` 的 `[workspace.package] version` 作为产物版本号，脚本内不包含版本常量；产物默认写入 `target/release/`（Linux 脚本可用 `--out-dir`、Windows 脚本可用 `-OutDir` 更换；`--skip-build` / `-SkipBuild` 复用已编译的二进制）。
>
> Release 构建统一启用根 `Cargo.toml` 的 `[profile.release]`（`opt-level = "s"`、`lto = "thin"`、`codegen-units = 1`、`strip = "symbols"`）。`scripts/installer.nsi` 不内置版本号，由 `build-setup-windows.ps1` 以 `/DAPP_VERSION` 传入；安装器以当前用户权限运行（`RequestExecutionLevel user`），启用 `SetCompressorDictSize 64`，安装前按安装目录停止旧进程，静默安装时不自动重启（由软件内更新脚本负责拉起新版）。

## 3. 版本号更新与 GitHub Actions 全自动发布

版本号的唯一来源是根 `Cargo.toml` 的 `[workspace.package] version`（全部 Workspace crate 经 `version.workspace = true` 继承）。TokenPulse 的版本检查与软件内自更新逻辑位于 `crates/dm-server/src/updater.rs`（主通道查询 `https://api.github.com/repos/DoraJasmine/TokenPulse/releases/latest`，并内置 `releases/latest` 302 重定向零限流兜底与 `SHA256SUMS.txt` 强制校验）。

### 更新通道的完整性保证

- 项目未使用 Tauri Updater 插件，未配置任何签名公钥，发布流程不生成安装包签名。
- 更新包的完整性完全依赖 SHA-256 摘要：优先使用 GitHub API 返回的资产 `digest`，否则从同一 Release 的 `SHA256SUMS.txt` 解析对应条目；二者均缺失时拒绝下载。
- 下载地址必须位于 `https://github.com/DoraJasmine/TokenPulse/releases/download/` 前缀下，下载大小上限 128 MiB。

### 发版步骤

1. 更新版本号。根 `Cargo.toml` 的 `[workspace.package] version` 是唯一权威来源，其余位置必须与之保持一致：
   - `Cargo.toml`：修改 `[workspace.package] version`；
   - `Cargo.lock`：执行 `cargo update -w`（或任一 `cargo build`）后，6 个 Workspace crate（`dm-cli`、`dm-collect`、`dm-core`、`dm-desktop`、`dm-server`、`dm-store`）的版本随之更新；
   - `src-tauri/tauri.conf.json`：`version` 字段为独立字面值，需手动同步；
   - `frontend/package.json` 与 `frontend/package-lock.json`：`version` 为独立字面值，需手动同步（前端运行时版本不读该字段，而由 `frontend/vite.config.ts` 读取根 `Cargo.toml` 注入 `__APP_VERSION__`，`frontend/src/lib/desktop.ts` 无需改动）；
   - `scripts/*.sh`、`scripts/build-setup-windows.ps1` 与 `scripts/installer.nsi`：无需改动，均从 `Cargo.toml` 取值；
   - `CHANGELOG.md`：新增 `## [X.Y.Z]` 章节。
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
   - **`Publish SHA256SUMS.txt & Release Notes`**：汇总该 Release 全部 7 份产物的 SHA-256 摘要，生成并上传 `SHA256SUMS.txt`，并按 `CHANGELOG.md` 中 `## [X.Y.Z]` 章节同步 Release Notes。
   - 亦支持在 GitHub Actions 页面通过 `workflow_dispatch` 指定 `tag` 补建并刷新 `SHA256SUMS.txt`；该方式默认只构建 Linux 产物，勾选 `include_windows` 才构建 Windows 安装包。

## 4. 发布后验证

1. 通过 `gh release view vX.Y.Z` 确认 8 份产物完整（7 个安装包 + `SHA256SUMS.txt`）且非草稿/非预发布。
2. 在本机桌面端点击顶栏「↑ 新版本 vX.Y.Z」打开更新弹窗，点击「立即下载并更新」，验证 SHA-256 校验、静默覆盖与自动重启。
3. 在「设置 → 多设备与远程」确认已连接远端出现版本更新提示，并验证「更新远端」成功。

## 5. 相关文档

- [部署与运行](./deployment.md)、[隐私与安全](./privacy.md)。
