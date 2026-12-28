import { useState, type MouseEvent } from "react";
import { desktopOpenExternal, getDesktopVersion, isDesktopRuntime } from "../lib/desktop";
import { Button } from "./Button";
import { BrandMark, IconCheck, IconCopy, IconExternalLink } from "./Icons";
import { MiddleTruncate } from "./MiddleTruncate";
import { SettingsSectionHeader } from "./settings/SettingsLayout";
import { toast } from "./Toast";
import { UpdatePanel } from "./UpdatePanel";

const REPO_URL = "https://github.com/DoraJasmine/TokenPulse";

function handleExternalClick(url: string) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (isDesktopRuntime()) {
      event.preventDefault();
      void desktopOpenExternal(url);
    }
  };
}

export function AboutPanel({
  dataDir,
  readOnly,
  embedded = false,
}: {
  dataDir?: string;
  deviceCount?: number;
  readOnly: boolean;
  embedded?: boolean;
}) {
  const [copyFeedback, setCopyFeedback] = useState<{ target: "version" | "dir"; ok: boolean } | null>(null);
  const verCopied = copyFeedback?.target === "version" && copyFeedback.ok;
  const dirCopied = copyFeedback?.target === "dir" && copyFeedback.ok;

  const version = getDesktopVersion();

  const copy = async (target: "version" | "dir", text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyFeedback({ target, ok: true });
      toast.success(target === "dir" ? "已复制本地数据目录路径" : "已复制版本诊断信息");
    } catch {
      setCopyFeedback({ target, ok: false });
      toast.error("复制失败，请手动选中复制");
    }
    window.setTimeout(() => setCopyFeedback(null), 2500);
  };

  const copyVersionInfo = () => {
    const lines = [
      `TokenPulse v${version}`,
      `数据目录: ${dataDir || "~/.tokenpulse"}`,
      `仓库: ${REPO_URL}`,
    ];
    void copy("version", lines.join("\n"));
  };

  const linkItems = [
    { href: REPO_URL, label: "GitHub" },
    { href: `${REPO_URL}/blob/main/CHANGELOG.md`, label: "更新日志" },
    { href: `${REPO_URL}/blob/main/docs/README.md`, label: "文档" },
    { href: `${REPO_URL}/issues`, label: "反馈" },
  ] as const;

  const links = (
    <>
      {linkItems.map(({ href, label }) => (
        <a
          key={label}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={handleExternalClick(href)}
          className="tp-tool-btn tp-tool-btn-surface inline-flex h-6 items-center gap-1 px-2 text-[11px] font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <IconExternalLink size={11} />
          <span>{label}</span>
        </a>
      ))}
    </>
  );

  if (embedded) {
    return (
      <section
        id="settings-about"
        className="tp-well p-4 sm:px-5"
        aria-label="关于 TokenPulse"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="tp-well-sub flex h-11 w-11 shrink-0 items-center justify-center rounded-xl">
              <BrandMark size={32} />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[15px] font-semibold text-foreground" translate="no">
                  TokenPulse
                </h2>
                <span className="tp-tag tp-tag-primary num font-mono">v{version}</span>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                本地优先的多工具 AI 编程观测与资产工作台
              </p>
            </div>
          </div>
          <Button variant="surface" size="sm" onClick={copyVersionInfo}>
            {verCopied ? <IconCheck size={11} className="text-success" /> : <IconCopy size={11} />}
            <span>{verCopied ? "已复制诊断" : "复制诊断"}</span>
          </Button>
        </div>

        <div className="mt-3.5 border-t border-border/50 pt-3.5">
          <UpdatePanel readOnly={readOnly} compact />
        </div>

        <div className="mt-3.5 flex flex-wrap items-center justify-between gap-3 border-t border-border/50 pt-3.5">
          <span className="text-xs text-muted-foreground">
            开源协议 <span className="text-foreground">MIT · © 2026 DoraJasmine</span>
          </span>
          <div className="flex flex-wrap items-center gap-1.5">{links}</div>
        </div>

        {copyFeedback && !copyFeedback.ok ? (
          <p role="alert" className="mt-2 text-[11px] text-destructive">
            复制失败，请手动选中复制。
          </p>
        ) : null}
        <span role="status" aria-live="polite" className="sr-only">
          {verCopied ? "已复制诊断信息" : ""}
        </span>
      </section>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <SettingsSectionHeader title="关于 TokenPulse" description="软件更新、本地数据目录与开源信息。" />

      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        {/* Left Card: Single Canonical Version + Primary Software Update */}
        <section className="tp-well flex min-w-0 flex-col gap-4 p-5">
          <div className="flex items-center gap-3.5">
            <div className="tp-well-sub flex h-12 w-12 shrink-0 items-center justify-center rounded-xl">
              <BrandMark size={36} />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-[17px] font-semibold tracking-[-0.02em] text-foreground" translate="no">
                  TokenPulse
                </h2>
                <span className="tp-tag tp-tag-primary num font-mono">v{version}</span>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                本地优先的多工具 AI 编程观测与资产工作台
              </p>
            </div>
          </div>

          <UpdatePanel readOnly={readOnly} compact />
        </section>

        {/* Right Card: Local Environment & Clean Links */}
        <section className="tp-well flex min-w-0 flex-col gap-3 p-5" aria-label="本地环境与开源信息">
          <h2 className="text-[13.5px] font-semibold text-foreground">本地环境</h2>

          <div className="flex items-center justify-between gap-3 border-t border-border/45 pt-3">
            <div className="min-w-0">
              <div className="text-[11px] text-muted-foreground">本地数据目录</div>
              <MiddleTruncate
                as="p"
                text={dataDir || "~/.tokenpulse"}
                maxChars={46}
                className="mt-0.5 font-mono text-[11.5px] text-foreground select-text"
              />
            </div>
            {dataDir ? (
              <Button variant="surface" size="sm" onClick={() => void copy("dir", dataDir)}>
                {dirCopied ? <IconCheck size={11} className="text-success" /> : <IconCopy size={11} />}
                <span>{dirCopied ? "已复制" : "复制"}</span>
              </Button>
            ) : null}
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-border/45 pt-3 text-xs">
            <span className="text-muted-foreground">开源协议</span>
            <span className="text-foreground">MIT · © 2026 DoraJasmine</span>
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-border/45 pt-3">
            {links}
            <Button variant="surface" size="sm" onClick={copyVersionInfo}>
              {verCopied ? <IconCheck size={11} className="text-success" /> : <IconCopy size={11} />}
              <span>{verCopied ? "已复制诊断" : "复制诊断"}</span>
            </Button>
          </div>

          {copyFeedback && !copyFeedback.ok ? (
            <p role="alert" className="text-[11px] text-destructive">
              复制失败，请手动选中复制。
            </p>
          ) : null}
          <span role="status" aria-live="polite" className="sr-only">
            {dirCopied ? "已复制本地数据目录路径" : verCopied ? "已复制诊断信息" : ""}
          </span>
        </section>
      </div>
    </div>
  );
}
