import { useState } from "react";
import {
  getDesktopPlatform,
  getDesktopVersion,
  isDesktopRuntime,
} from "../lib/desktop";
import { BrandMark, IconCheck } from "./Icons";
import { UpdatePanel } from "./UpdatePanel";

const REPO_URL = "https://github.com/DoraJasmine/TokenPulse";

const PLATFORM_LABELS: Record<string, string> = {
  windows: "Windows 桌面客户端",
  linux: "Linux 桌面客户端",
  macos: "macOS 桌面客户端",
  web: "浏览器 Web 工作台",
};

const HIGHLIGHTS = [
  {
    title: "8+ AI 工具增量账本",
    desc: "基于 Rust + SQLite WAL 毫秒级增量采集 Claude Code、Codex、Kimi Code、Cursor、Antigravity、ZCode、dsh、Oh My Pi，零 Node.js 运行时依赖。",
  },
  {
    title: "SSH 一键免 sudo 远程部署",
    desc: "填写 SSH 主机即可全自动推送安装、配置随机令牌与内置加密隧道，远端服务器无需直连 GitHub 也能零门槛接入。",
  },
  {
    title: "跨设备自动汇入总览与日志",
    desc: "已连接的直连与 SSH 隧道设备自动汇入总览、洞察、热力图、工作区、额度测算及逐笔请求日志，并清晰标注设备来源。",
  },
  {
    title: "官方额度观测与等效容量测算",
    desc: "实时拉取与后台采样官方额度窗口，展示剩余比例、变化曲线与重置倒计时，支持自定义多设备/多工具来源反推等效容量。",
  },
  {
    title: "统一会话中心与 9 工具扩展矩阵",
    desc: "跨设备只读浏览会话全文与大纲，一站式管理 9 款工具的全局/项目级 MCP Server 与 Skills，支持探活与自动备份。",
  },
  {
    title: "全平台分发与软件内同步更新",
    desc: "提供 Windows setup.exe 与 Linux .AppImage / .rpm / .deb / .tar.gz，支持软件内 SHA-256 校验自更新及一键同步升级远端服务。",
  },
];

export function AboutPanel({
  dataDir,
  deviceCount,
  readOnly,
}: {
  dataDir?: string;
  deviceCount: number;
  readOnly: boolean;
}) {
  const [diagCopied, setDiagCopied] = useState(false);
  const [dirCopied, setDirCopied] = useState(false);

  const version = getDesktopVersion();
  const desktop = isDesktopRuntime();
  const platform = getDesktopPlatform();
  const runtimeLabel = PLATFORM_LABELS[platform] ?? (desktop ? "桌面客户端" : "Web 工作台");

  const copyDiagnostics = () => {
    const lines = [
      `TokenPulse: v${version}`,
      `运行形态: ${runtimeLabel}`,
      `工作模式: ${readOnly ? "只读模式" : "标准读写模式"}`,
      `已汇总设备数: ${Math.max(1, deviceCount)}`,
      `数据目录: ${dataDir || "~/.tokenpulse"}`,
      `仓库地址: ${REPO_URL}`,
    ];
    navigator.clipboard
      ?.writeText(lines.join("\n"))
      .then(() => {
        setDiagCopied(true);
        window.setTimeout(() => setDiagCopied(false), 1800);
      })
      .catch(() => {});
  };

  const copyDataDir = () => {
    if (!dataDir) return;
    navigator.clipboard
      ?.writeText(dataDir)
      .then(() => {
        setDirCopied(true);
        window.setTimeout(() => setDirCopied(false), 1600);
      })
      .catch(() => {});
  };

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-lg font-semibold tracking-tight text-foreground">关于 TokenPulse</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          版本信息、架构特性、隐私红线与项目链接
        </p>
      </div>

      {/* Hero Brand Identity Card */}
      <section className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
        <div className="flex flex-col gap-5 p-6 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-4">
            <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl border border-border/70 bg-secondary/40 shadow-sm">
              <BrandMark size={44} />
            </div>
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-xl font-bold tracking-tight text-foreground">TokenPulse</h2>
                <span className="rounded-full bg-primary/12 px-2.5 py-0.5 font-mono text-xs font-semibold text-primary">
                  v{version}
                </span>
                <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                  {runtimeLabel}
                </span>
                <span className="rounded-full bg-success/12 px-2 py-0.5 text-[11px] font-medium text-success">
                  MIT License
                </span>
              </div>
              <p className="max-w-xl text-xs leading-relaxed text-muted-foreground">
                本地优先、隐私优先的 AI 编程工具全链路观测与多设备协作工作台——统一掌控用量、费用、缓存效率、官方额度、会话历史与 MCP / Skills。
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={copyDiagnostics}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-secondary"
            >
              {diagCopied ? <IconCheck size={13} className="text-success" /> : null}
              <span>{diagCopied ? "已复制环境信息" : "复制环境信息"}</span>
            </button>
            <a
              href={REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
            >
              GitHub 仓库
            </a>
          </div>
        </div>

        {/* Quick Links Strip */}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border/60 bg-secondary/25 px-6 py-3 text-xs">
          <a
            href={`${REPO_URL}/releases`}
            target="_blank"
            rel="noreferrer"
            className="text-muted-foreground transition-colors hover:text-primary"
          >
            版本发布 (Releases) →
          </a>
          <a
            href={`${REPO_URL}/blob/main/CHANGELOG.md`}
            target="_blank"
            rel="noreferrer"
            className="text-muted-foreground transition-colors hover:text-primary"
          >
            更新日志 (Changelog) →
          </a>
          <a
            href={`${REPO_URL}/blob/main/docs/README.md`}
            target="_blank"
            rel="noreferrer"
            className="text-muted-foreground transition-colors hover:text-primary"
          >
            完整文档中心 →
          </a>
          <a
            href={`${REPO_URL}/issues`}
            target="_blank"
            rel="noreferrer"
            className="text-muted-foreground transition-colors hover:text-primary"
          >
            问题反馈 (Issues) →
          </a>
        </div>
      </section>

      {/* Version Check & In-App Updater */}
      <section className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
        <UpdatePanel readOnly={readOnly} />
      </section>

      {/* Core Capabilities Grid */}
      <section className="rounded-xl border border-border bg-card p-5 shadow-card">
        <div className="mb-3.5">
          <h3 className="text-sm font-semibold text-foreground">核心设计理念与能力</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            原生性能、零云端上传、多机协同，一次部署即可掌控所有 AI 编程工具
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {HIGHLIGHTS.map((item) => (
            <div
              key={item.title}
              className="rounded-lg border border-border/65 bg-secondary/25 p-3.5"
            >
              <div className="text-xs font-semibold text-foreground">{item.title}</div>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{item.desc}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Runtime, Stack & Privacy Details */}
      <section className="rounded-xl border border-border bg-card p-5 shadow-card">
        <h3 className="mb-3 text-sm font-semibold text-foreground">运行环境与技术栈</h3>
        <dl className="divide-y divide-border/50 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
            <dt className="text-muted-foreground">当前版本</dt>
            <dd className="font-mono font-medium text-foreground">v{version}</dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
            <dt className="text-muted-foreground">运行形态</dt>
            <dd className="text-foreground">
              {runtimeLabel} · {readOnly ? "只读模式" : "标准模式"}（已汇总 {Math.max(1, deviceCount)} 台设备）
            </dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
            <dt className="text-muted-foreground">本地数据目录</dt>
            <dd className="flex items-center gap-2">
              <span className="break-all font-mono text-[11px] text-foreground">
                {dataDir || "~/.tokenpulse"}
              </span>
              {dataDir ? (
                <button
                  type="button"
                  onClick={copyDataDir}
                  className="shrink-0 rounded border border-border/80 bg-background px-2 py-0.5 text-[11px] text-muted-foreground hover:bg-secondary hover:text-foreground"
                >
                  {dirCopied ? "已复制" : "复制"}
                </button>
              ) : null}
            </dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
            <dt className="text-muted-foreground">核心技术栈</dt>
            <dd className="font-mono text-[11px] text-foreground">
              Rust 2024 · Axum · SQLite WAL · Tauri v2 · React 19 · Tailwind CSS
            </dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
            <dt className="text-muted-foreground">隐私与安全边界</dt>
            <dd className="text-right text-[11px] text-muted-foreground">
              纯 127.0.0.1 回环监听 · Origin 写校验 · 会话正文零落库 · 接口零明文密钥
            </dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 py-2.5">
            <dt className="text-muted-foreground">开源协议与版权</dt>
            <dd className="text-foreground">
              MIT License · Copyright © 2026 DoraJasmine
            </dd>
          </div>
        </dl>
      </section>
    </div>
  );
}
