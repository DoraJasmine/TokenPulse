# 构建与发布指南

正式发布的验收对象是**同一个提交、同一个版本号、七个安装或分发包以及覆盖这七个包的 `SHA256SUMS.txt`**。正常标签推送期间 Release 保持草稿，待预期资产与校验清单全部核对通过后才公开发布；但各平台仍分步上传，且手动补发可仅构建 Linux，发布后仍应独立校验全部资产与摘要。

## 1. 确定版本和发布提交

从仓库根目录操作。先确认目标分支、待发布提交和工作区内容，不要把本机数据目录、密钥、日志、测试账号或打包暂存目录带入版本库。

| 位置 | 维护动作 |
| --- | --- |
| [Cargo.toml](../Cargo.toml) 的 `[workspace.package].version` | 版本号的权威来源。使用不带 `v` 的 `X.Y.Z`，保留 `version = "X.Y.Z"` 的独立行格式；Linux 脚本读取首个匹配该格式的版本行 |
| [Cargo.lock](../Cargo.lock) | 修改工作区版本后执行 `cargo update --workspace`，检查 `dm-core`、`dm-collect`、`dm-store`、`dm-server`、`dm-cli`、`dm-desktop` 的版本一致，排除无关依赖变动 |
| [tauri.conf.json](../src-tauri/tauri.conf.json)、[package.json](../frontend/package.json)、[package-lock.json](../frontend/package-lock.json) | 同步独立的 `version` 字段；前端锁文件的顶层及 `packages[""]` 都要改。运行时前端版本由 [vite.config.ts](../frontend/vite.config.ts) 读取工作区版本并注入 `__APP_VERSION__` |
| [CHANGELOG.md](../CHANGELOG.md) | 添加 `## [X.Y.Z]` 二级标题和正文。标题可追加日期，方括号内不含 `v`。核对用户可见变化与中英文说明、相关开发文档一致 |

版本更新后再执行锁定依赖的构建。不要在打包脚本或安装器里单独调整文件名来弥补版本不一致。应用更新器比较主要、次要和修订版本号，忽略 `-`、`+` 后的后缀；只换后缀不能可靠触发升级。

## 2. 发布前检查

[CI](../.github/workflows/ci.yml) 在 `main`、`工作分支` 的推送及拉取请求上运行，矩阵为 Ubuntu 与 Windows，使用 Node.js 22 和稳定版 Rust（含 `rustfmt`、`clippy`）。工作区声明 Rust 2024、`rust-version = "1.85"`。**推送版本标签并不会等待 CI 验证通过**，发布前应先确认目标提交的结果。

```bash
npm --prefix frontend ci
npm --prefix frontend run build
npm --prefix frontend test
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo build --locked -p dm-cli
```

前端构建先做 `tsc --noEmit`，再由 Vite 生成 `frontend/dist`。[dm-server](../crates/dm-server/src/routes.rs) 从该目录嵌入资源，**无头包也需要前端**。`npm --prefix frontend test` 运行 `frontend/src` 下全部 17 个纯逻辑测试文件。

CI 的最后一步是独立编译 CLI，不是制作安装包；当前不维护 macOS CI 或安装包发布。开发环境配置见[开发指南](./development.md)。

## 3. 在本地复现打包

脚本默认从 `target/release/` 读取二进制，产物也写入该目录。`--out-dir DIR`（Windows 为 `-OutDir DIR`）只改产物目录，不会改变 Cargo 二进制查找位置。使用自定义 `CARGO_TARGET_DIR` 或交叉编译目录时需特别核对。`--skip-build` / `-SkipBuild` 跳过前端和 Rust 编译，**只在确认当前平台的二进制来自同一发布提交时复用**。

### 3.1 Windows x64

准备 PowerShell 5.1 或更高版本、Windows Rust 桌面构建环境和 NSIS 3.x。在仓库根目录运行：

```powershell
npm.cmd --prefix frontend ci
.\scripts\build-setup-windows.ps1
.\target\release\tokenpulse-cli.exe --version
```

[构建脚本](../scripts/build-setup-windows.ps1) 依次查找 `%LOCALAPPDATA%\tauri\NSIS-3.13`、两个 Program Files 目录下的 NSIS、`PATH` 中的 `makensis`。脚本编译 `dm-desktop` 的 `TokenPulse.exe` 和 `dm-cli` 的 `tokenpulse-cli.exe`，重建 `target/installer-stage/bin/`，加入 `tokenpulse.cmd`、`doramonitor.cmd`，最后向 [installer.nsi](../scripts/installer.nsi) 传入 `/DAPP_VERSION`、暂存路径、输出文件名和图标。

安装器使用当前用户权限，安装前按安装目录处理旧进程。**直接执行静默安装并不等于禁止重启**：`/S` 成功后，若 `TOKENPULSE_UPDATER_RELAUNCH` 不为 `1`，安装器会尝试启动桌面程序；应用内更新（`updater.rs`）将该变量设为 `0` 由 NSIS `.onInstSuccess` 负责重启，而远程 SSH 升级（`remote_provision.rs`）设为 `1` 以抑制桌面重启。

### 3.2 Linux x86_64

下面的顺序对应发布工作流。在 Ubuntu 构建机上先准备 `dpkg-deb`、`pkg-config`、`curl`、`tar` 及桌面和打包依赖：

```bash
sudo apt-get update
sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
  librsvg2-dev libssl-dev patchelf rpm file pkg-config curl
npm --prefix frontend ci
bash scripts/build-deb-linux.sh --desktop
bash scripts/build-deb-linux.sh --headless --skip-build
bash scripts/build-rpm-linux.sh --desktop --skip-build
bash scripts/build-appimage-linux.sh --skip-build
bash scripts/build-tarball-linux.sh --skip-build
```

第一条打包命令编译桌面端与 CLI，其余脚本复用它们。单独运行时注意：

- [DEB 脚本](../scripts/build-deb-linux.sh) 默认 `--auto`，缺少 GTK3、WebKitGTK 4.1 或应用指示器开发包时回退为无头包。正式发布显式使用 `--desktop`。仅需 CLI 和 Web 时可在安装前端依赖后单独运行 `bash scripts/build-deb-linux.sh --headless`。
- [RPM 脚本](../scripts/build-rpm-linux.sh) 需要 `rpmbuild`，默认桌面模式。本地也支持 `--headless`，但工作流不上传无头 RPM。
- [AppImage 脚本](../scripts/build-appimage-linux.sh) 需要两个二进制。优先使用 `PATH` 中的 `appimagetool`，否则通过 `curl` 下载当前架构对应工具。离线打包须提前准备工具。
- [压缩包脚本](../scripts/build-tarball-linux.sh) 独立编译时**只构建 CLI**。只有已存在可执行的 `target/release/TokenPulse` 时才额外生成桌面压缩包；旧桌面文件同样会被打入，不能仅凭文件名判断版本。

### 3.3 对照产物名称和内容

下表中的 `V` 是不含 `v` 的版本号。发布工作流的 Linux 校验和上传步骤写明 `amd64` / `x86_64`；本地脚本能识别其他架构不代表 Release 已提供对应包。

| 分发形式 | 正式文件名 | 内容检查 |
| --- | --- | --- |
| Windows 安装程序 | `TokenPulse-V-x64-setup.exe` | 在隔离测试环境安装，检查 `bin` 中桌面端、CLI 和两个命令转发脚本 |
| Linux 桌面 DEB | `tokenpulse_V_amd64.deb` | `dpkg-deb --info`、`dpkg-deb --contents` 查看元数据和两个程序 |
| Linux 无头 DEB | `tokenpulse_V_amd64-headless.deb` | 另查 CLI 和用户服务单元，不应依赖桌面二进制 |
| Linux 桌面 RPM | `tokenpulse-V-1.x86_64.rpm` | `rpm -qpi`、`rpm -qpl` 查看版本和文件列表 |
| Linux AppImage | `TokenPulse-V-x86_64.AppImage` | `file` 检查格式，在临时目录用安装包绝对路径加 `--appimage-extract` 查看 `squashfs-root/AppRun`、`usr/bin/` |
| Linux 无头压缩包 | `tokenpulse-V-linux-x86_64.tar.gz` | `tar -tzf` 检查 `tokenpulse` 和 `install.sh` |
| Linux 桌面压缩包 | `tokenpulse-V-linux-x86_64-desktop.tar.gz` | `tar -tzf` 另查大写的 `TokenPulse` |

工作流对 Linux 桌面 DEB、RPM、AppImage 和两个压缩包做元数据、解包或目录检查；无头 DEB 也上传，但没有同样的单独内容检查。检查目录不能替代安装后验证，尤其要比较实际程序输出的版本与包名。

## 4. 推送标签与补发

### 正常发布

完成版本变更、评审并同步 `main` 后，在已确认的发布提交上取版本、创建附注标签并推送。下面的 Bash 命令只推送该标签，前提是当前 `HEAD` 已经是通过检查的目标提交：

```bash
V=$(sed -n 's/^version = "\([^"]*\)".*/\1/p' Cargo.toml | head -n 1)
test -n "$V" || exit 1
TAG="v$V"
git tag -a "$TAG" -m "TokenPulse $TAG"
git push origin "$TAG"
```

[release.yml](../.github/workflows/release.yml) 匹配 `v*` 标签推送，使用 `contents: write`。各任务均检出目标标签（手动补发时为输入的 `tag`）。执行关系如下：

1. `prepare-release` 先用 `[workspace.package].version` 校验 `$TAG == "v$VERSION"`，不一致直接失败；随后幂等创建**草稿**（`--draft`）Release，避免 `build-linux-deb` 与 `build-windows-setup` 并行上传时竞态报错，也避免构建期间 `releases/latest` 指向空版本。两个平台任务均通过 `gh release upload --clobber` 上传各自产物；相同文件名会被覆盖，不同文件名的旧资产不会自动删除。
2. `publish-checksums` 在双平台都成功时执行（或在手动 `workflow_dispatch` 且未勾选 `include_windows` 时于 Linux 打包成功后执行）。先同步说明，再校验资产、生成摘要并发布。
3. 说明步骤取标签去掉前导 `v` 后的版本，在 `CHANGELOG.md` 中匹配 `## [版本]` 到下一个同类标题之间的正文。找不到对应章节时直接失败退出，防止发布空说明；能解析上一个标签时追加版本比较链接。
4. 发布步骤再次校验 `$TAG == "v$VERSION"`，然后核对预期资产齐全且均带 `sha256:` 摘要：六个 Linux 包（桌面与无头 DEB、RPM、AppImage、两个压缩包），推送标签或勾选 `include_windows` 时另加 Windows `setup.exe`。任一缺失即失败，Release 保持草稿。校验通过后列出 Release **当前全部资产**，按名称排序，跳过 `SHA256SUMS.txt` 自身和没有 `sha256:` 摘要的文件，输出 `摘要  文件名`，以 `--clobber` 上传 `SHA256SUMS.txt`。它复用平台提供的 `digest`，不下载文件重新计算。
5. 清单上传成功后执行 `gh release edit "$TAG" --draft=false` 公开发布。

### 手动补发

`workflow_dispatch` 必须提供 `tag` 输入（无默认值），各任务均以 `ref: ${{ inputs.tag || github.ref }}` 检出该标签，并在 `prepare-release` 与 `publish-checksums` 中校验其与该标签下 `Cargo.toml` 的 `[workspace.package].version` 一致。建议同时通过 `--ref "$TAG"` 指定工作流定义所在标签，确保工作流脚本、标签代码、工作区版本和变更记录一致。例如在已设置 `TAG` 的 Bash 终端：

```bash
gh workflow run release.yml --ref "$TAG" -f tag="$TAG" -f include_windows=true
```

省略 `include_windows` 或设为 `false` 时只构建 Linux；设为 `true` 时**同时**构建 Linux 与 Windows，没有只构建 Windows 或只刷新摘要的开关。补发后再次检查整个资产集合和清单，不能只检查重跑的任务。

## 5. 发布后验证

### 5.1 独立验证资产集合与 SHA-256

在 Linux 或提供 GNU `sha256sum` 的 Bash 环境中，沿用上节的 `TAG`、`V`，先查看 Release 是否为非草稿、非预发布，版本说明与七个包加一份清单是否齐全。以下命令下载到新目录，不覆盖已有安装包：

```bash
gh release view "$TAG" --json tagName,isDraft,isPrerelease,body,assets \
  --jq '{tagName,isDraft,isPrerelease,body,files:[.assets[].name]}'
check_dir=$(mktemp -d) || exit 1
gh release download "$TAG" --dir "$check_dir" || exit 1
(
  set -eu
  cd "$check_dir"
  printf '%s\n' "TokenPulse-$V-x64-setup.exe" "TokenPulse-$V-x86_64.AppImage" \
    "tokenpulse_${V}_amd64.deb" "tokenpulse_${V}_amd64-headless.deb" \
    "tokenpulse-$V-1.x86_64.rpm" "tokenpulse-$V-linux-x86_64.tar.gz" \
    "tokenpulse-$V-linux-x86_64-desktop.tar.gz" | sort > expected
  awk '{print $2}' SHA256SUMS.txt | sort > listed
  diff -u expected listed
  sha256sum --check --strict SHA256SUMS.txt
)
```

先比较清单中的文件名，再验证下载内容；单独执行 `sha256sum --check` 无法发现清单漏列的包。额外资产仍需对照 `gh release view` 输出排查。摘要能检测字节内容是否与发布源一致，不能代替独立签名；当前工作流没有生成安装包签名。

### 5.2 验证实际更新路径

使用**旧版本的隔离安装实例**。不要在开发目录运行的程序上直接试装：Windows 更新器在可执行文件不位于 `bin` 下时会另选安装根目录。先取服务返回的本机 URL，检查版本与策略：

```bash
base=$(tokenpulse status | jq -er 'select(.running) | .url') || exit 1
curl -fsS "$base/api/version-check" | jq '{ok,currentVersion,latestVersion,hasUpdate,canAutoUpdate,installStrategy,assetName,error}'
```

[更新器](../crates/dm-server/src/updater.rs) 先读取官方仓库 `releases/latest` API；获取不到有效版本时再解析发布页重定向并推导文件名。HTTP 请求成功也可能返回 `ok: false`，此时查看 `error`。`canAutoUpdate: true` 表示可以发起更新任务，**不保证自动完成安装**。

| `installStrategy` | 安装路径与验收点 |
| --- | --- |
| `windows_nsis` | 选择 Windows 安装程序，校验后通过 PowerShell 执行静默安装并重新启动。核对安装目录、`updates/last-update.log` 和重启后的版本 |
| `linux_self_replace` | Linux 下既不在 `/usr/`、`/opt/`、`/bin/` 中、文件名又不是 `TokenPulse` 的程序。优先用无头压缩包，回退到无头或桌面 DEB；提取 CLI 后在当前可执行文件目录替换。检测到 `INVOCATION_ID` 时优先请求重启用户服务 `tokenpulse-web.service` |
| `deb_manual` | Linux 系统目录中的程序或名为 `TokenPulse` 的桌面程序。按 AppImage 环境及发行版选择包，不限于 DEB；校验后进入 `manual_install`，需查看 `manualCommand` 并人工完成安装 |
| `manual` | 其他平台需手动安装，不应期待自动替换 |

在测试实例中通过界面发起更新，或发送 `POST /api/update/start`。`202` 仅表示已启动任务；重复启动返回 `409 update_already_running`，旧库模式返回 `403 read_only`。用 `GET /api/update/status` 查看 `stage`、`message`、`error`、`downloadedPath` 与 `manualCommand`。重启后重新获取 URL，核对 `currentVersion`；只看下载进度达到 100% 不足以确认升级成功。

软件内更新只接受 `https://github.com/DoraJasmine/TokenPulse/releases/download/` 前缀下的安装包地址，下载上限为 128 MiB。先使用有效的资产 `digest`，否则从同一 Release 的 `SHA256SUMS.txt` 按完整文件名解析。缺少摘要时拒绝下载；已有缓存也须校验匹配才会复用。下载后校验失败会删除临时文件，不会进入安装步骤。

还应在已授权的测试节点上验证远程升级并重新读取对端版本。[远程部署](../crates/dm-server/src/remote_provision.rs) 校验发布渠道的 Linux 包时需要 `SHA256SUMS.txt`；即使本机更新能直接用 API 的 `digest`，也不能省略清单或无头包。具体安装和服务管理见[部署与运行](./deployment.md)。

## 6. 失败定位

| 症状 | 检查点 → 处置 |
| --- | --- |
| `--locked` 拒绝构建，或程序版本与包名不同 | 先比对工作区和锁文件、前端与 Tauri 版本，再看是否使用旧 `dist` 或 `--skip-build`。从同一发布提交重新构建，不要直接重命名旧包 |
| Windows 找不到 `makensis.exe`；Linux 只有无头包 | 分别核对 NSIS 安装位置和 `PATH`、`pkg-config` 探测结果及打包模式；缺少桌面压缩包时先确认同版本 `target/release/TokenPulse` 可执行 |
| Release 已公开但文件不全 | 分别检查两项构建和上传日志、手动触发的 `include_windows`、目标标签及权限。补齐失败平台后重新对照资产和摘要，不能据清单任务成功判定发布完成 |
| 版本说明未更新或出现旧版本文件 | 对照工作流实际检出提交、`tag` 输入和 `## [X.Y.Z]` 标题。确认旧文件归属，修正发布资产后重新生成并核对清单 |
| 发现新版本但无法下载或校验失败 | 检查 `assetName`、架构、大小、下载前缀和摘要来源；按上节独立校验，确认发布源与缓存一致后再试。不要绕过 SHA-256 校验 |
| 更新后版本没有变化 | 先区分 `manual_install` 与 `restarting`，再查 Windows 安装日志或 Linux 用户服务及可执行文件写权限。确认终端和桌面启动的不是不同安装副本 |
