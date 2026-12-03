# npm 发布与预览

本文适用于维护者。普通用户直接执行 `npm install -g doramonitor`，不需要运行发布步骤。

## 1. 公开仓库与发布前检查

1. 公开 GitHub 仓库前审查完整 Git 历史中的凭据、私人路径、同步配置和本机数据；当前文件删除不能清除历史泄露，疑似凭据必须轮换。
2. 确认工作区只包含准备发布的修改，版本号符合 semver。
3. 检查 `package.json` 的名称、版本、仓库、作者、许可证和 `files` 白名单。
4. 运行完整门禁：

   ```bash
   npm ci
   npm test
   npm run build
   ```

5. 检查包内容，不上传本机配置、日志、凭据或会话：

   ```bash
   npm pack --dry-run
   npm publish --dry-run
   ```

`prepack` 会自动再次执行测试和前端构建，确保 tarball 中的 `dist/` 与源码一致。

## 2. 本地 tarball 预览

```bash
npm pack
SMOKE="$(mktemp -d)"
npm install --prefix "$SMOKE" ./doramonitor-<version>.tgz
"$SMOKE/node_modules/.bin/doramonitor" --version
"$SMOKE/node_modules/.bin/doramonitor" tools
"$SMOKE/node_modules/.bin/doramonitor" web --background --no-open
```

访问 `http://127.0.0.1:3847/api/health` 应返回 `{ "ok": true }`。验证后停止刚启动的服务并删除临时目录。

Windows 使用 `npm install --prefix .tmp/smoke ./doramonitor-<version>.tgz`，入口位于 `.tmp/smoke/node_modules/.bin/doramonitor`。隔离目录安装不会改动现有全局命令。

## 3. 发版清单（建议顺序）

1. 对齐 `CHANGELOG.md` 与用户可见行为；必要时刷新 `assets/screenshot.png`（注意隐私：勿露出真实 cwd / 账号）。
2. 跑通 §1 门禁（`npm test` + `npm run build`；`prepack` 也会再跑一遍）。
3. bump `package.json` / `package-lock.json` 版本号并单独 commit。
4. `git push` → 打 annotated tag → `gh release create`（见 §4）。
5. 维护者明确要求时再 `npm publish`（见 §5）；未登录 registry 时先 `npm login`。

## 4. GitHub Release（自更新探测数据源）

看板的新版本探测读取 `api.github.com/repos/DoraJasmine/DoraMonitor/releases/latest`（限额耗尽时回退解析 releases 页面 302）。`/releases/latest` 只返回**非预发布、非草稿**的 Release，且必须先 push 版本号 bump 的提交（源码部署的自更新走 `git fetch`）：

```bash
npm version patch --no-git-tag-version
git add package.json package-lock.json && git commit -m "chore: vX.Y.Z" && git push origin main
git tag vX.Y.Z && git push origin vX.Y.Z
gh release create vX.Y.Z --title "vX.Y.Z" --notes "变更摘要"
```

GitHub Release **不上传** `DoraMonitor.exe`。对外安装渠道是 npm（`npm install -g doramonitor`）和源码部署（`npm run deploy`）。`npm run dist` 只在本机构建单文件包，产物留在 `dist-pkg/`，不进 Release，也不进 npm tarball。

发布后在旧版本实例上验证 `GET /api/version-check?force=1` 返回 `updateAvailable: true`（运行中的进程在 require 缓存里仍是旧版本号，磁盘 bump 不影响其"当前版本"判定），再从看板触发一键更新走完全链路。tag 与 Release 均不触发 npm 发布（CI 仅跑测试），正式 npm 发布见下节。

## 5. 正式发布（需要维护者明确执行）

```bash
npm whoami
npm publish
```

`publishConfig.access` 已设为 `public`。发布是不可逆的对外操作：不要通过脚本自动执行，也不要在仅要求“预览”时运行正式发布。 npm 不允许覆盖同一版本，发布后如需修正必须提升版本号。

## 6. 发布后验证

在一个不包含源码目录的环境执行：

```bash
npm install -g doramonitor@<version>
doramonitor --version
doramonitor web --background --no-open
```

同时检查 GitHub Releases、README 截图、文档链接和仓库的公开可见性。公开仓库与 npm 发布是两个独立操作。
