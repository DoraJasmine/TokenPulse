import { useState } from "react";
import { getDesktopVersion } from "../lib/desktop";
import { BrandMark, IconCheck } from "./Icons";
import { UpdatePanel } from "./UpdatePanel";

const REPO_URL = "https://github.com/DoraJasmine/TokenPulse";

export function AboutPanel({
  dataDir,
  readOnly,
}: {
  dataDir?: string;
  deviceCount?: number;
  readOnly: boolean;
}) {
  const [verCopied, setVerCopied] = useState(false);
  const [dirCopied, setDirCopied] = useState(false);

  const version = getDesktopVersion();

  const copyVersionInfo = () => {
    const lines = [
      `TokenPulse v${version}`,
      `数据目录: ${dataDir || "~/.tokenpulse"}`,
      `仓库: ${REPO_URL}`,
    ];
    navigator.clipboard
      ?.writeText(lines.join("\n"))
      .then(() => {
        setVerCopied(true);
        window.setTimeout(() => setVerCopied(false), 1800);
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
        <h1 className="text-lg font-semibold tracking-tight text-foreground">关于</h1>
        <p className="mt-1 text-sm text-muted-foreground">版本信息、软件更新与项目链接</p>
      </div>

      {/* Compact Brand Header */}
      <section className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
        <div className="flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3.5">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-secondary/40">
              <BrandMark size={38} />
            </div>
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-bold tracking-tight text-foreground">TokenPulse</h2>
                <span className="rounded-full bg-primary/12 px-2 py-0.5 font-mono text-xs font-semibold text-primary">
                  v{version}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                本地优先的多工具 AI 编程观测与资产工作台
              </p>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={copyVersionInfo}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-secondary"
            >
              {verCopied ? <IconCheck size={13} className="text-success" /> : null}
              <span>{verCopied ? "已复制" : "复制版本信息"}</span>
            </button>
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-8 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
            >
              GitHub
            </a>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border/60 bg-secondary/20 px-5 py-2.5 text-xs">
          <a
            href={`${REPO_URL}/releases`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted-foreground transition-colors hover:text-primary"
          >
            版本发布
          </a>
          <a
            href={`${REPO_URL}/blob/main/CHANGELOG.md`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted-foreground transition-colors hover:text-primary"
          >
            更新日志
          </a>
          <a
            href={`${REPO_URL}/blob/main/docs/README.md`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted-foreground transition-colors hover:text-primary"
          >
            使用文档
          </a>
          <a
            href={`${REPO_URL}/issues`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted-foreground transition-colors hover:text-primary"
          >
            问题反馈
          </a>
        </div>
      </section>

      {/* Software Update */}
      <section className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
        <UpdatePanel readOnly={readOnly} />
      </section>

      {/* Essential Info */}
      <section className="rounded-xl border border-border bg-card px-5 py-1 shadow-card">
        <dl className="divide-y divide-border/50 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 py-3">
            <dt className="text-muted-foreground">当前版本</dt>
            <dd className="font-mono font-medium text-foreground">v{version}</dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 py-3">
            <dt className="text-muted-foreground">数据目录</dt>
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
          <div className="flex flex-wrap items-center justify-between gap-2 py-3">
            <dt className="text-muted-foreground">开源协议</dt>
            <dd className="text-foreground">MIT License · Copyright © 2026 DoraJasmine</dd>
          </div>
        </dl>
      </section>
    </div>
  );
}
