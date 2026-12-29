import { useCallback, useEffect, useState, type MouseEvent } from "react";
import {
  fetchUpdateStatus,
  fetchVersionCheck,
  formatBytes,
  getAutoCheckUpdates,
  getCachedUpdateJob,
  getCachedVersionCheck,
  setAutoCheckUpdates,
  setCachedUpdateJob,
  startInAppUpdate,
  UPDATE_INFO_EVENT,
  type UpdateJobState,
  type VersionCheckInfo,
} from "../lib/updater";
import { desktopOpenExternal, getDesktopVersion, isDesktopRuntime } from "../lib/desktop";
import { AnimatedCollapse } from "./AnimatedCollapse";
import { Switch } from "./Switch";
import { Button } from "./Button";
import { Modal } from "./Modal";
import { SafeMarkdown } from "./SafeMarkdown";
import { toast } from "./Toast";
import { IconCheck, IconClose, IconDownload, IconRefresh } from "./Icons";

function openExternalLink(url: string) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (isDesktopRuntime()) {
      event.preventDefault();
      void desktopOpenExternal(url);
    }
  };
}

function useUpdateController(initialInfo?: VersionCheckInfo | null) {
  const [info, setInfo] = useState<VersionCheckInfo | null>(
    () => initialInfo ?? getCachedVersionCheck(),
  );
  const [checking, setChecking] = useState(false);
  const [job, setJobState] = useState<UpdateJobState | null>(() => getCachedUpdateJob());
  const setJob = useCallback(
    (next: UpdateJobState | null | ((prev: UpdateJobState | null) => UpdateJobState | null)) => {
      setJobState((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        setCachedUpdateJob(resolved);
        return resolved;
      });
    },
    [],
  );
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [cmdCopied, setCmdCopied] = useState(false);
  const [stalled, setStalled] = useState(false);
  const restarting = job?.stage === "restarting";
  const isUpdating = Boolean(starting || job?.running || restarting);

  useEffect(() => {
    if (initialInfo) setInfo(initialInfo);
  }, [initialInfo]);

  useEffect(() => {
    const onInfo = (ev: Event) => {
      const detail = (ev as CustomEvent<VersionCheckInfo>).detail;
      if (detail) setInfo(detail);
    };
    window.addEventListener(UPDATE_INFO_EVENT, onInfo);
    return () => window.removeEventListener(UPDATE_INFO_EVENT, onInfo);
  }, []);

  // Hydrate an existing job, but never overwrite one started in this view.
  useEffect(() => {
    let active = true;
    fetchUpdateStatus()
      .then((st) => {
        if (active && st.stage !== "idle") setJob((current) => current ?? st);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  // Bound the wait even if a request never settles. A progressing download
  // may take longer than a minute; restarting has a fixed deadline.
  const downloaded = restarting ? 0 : job?.downloadedBytes;
  useEffect(() => {
    if (!isUpdating || stalled) return;
    const timer = window.setTimeout(() => setStalled(true), 60_000);
    return () => window.clearTimeout(timer);
  }, [isUpdating, stalled, job?.stage, downloaded]);

  useEffect(() => {
    if (stalled || (!job?.running && !restarting)) return;
    const controller = new AbortController();
    const { signal } = controller;
    const delay = restarting ? 1500 : 500;
    const poll = async () => {
      if (!document.hidden) {
        try {
          if (restarting) {
            const response = await fetch("/api/health", { cache: "no-store", signal });
            if (!signal.aborted && response.ok) {
              window.location.reload();
              return;
            }
          } else {
            const next = await fetchUpdateStatus();
            if (!signal.aborted) setJob(next);
          }
        } catch {
          // The server can disappear when the installer takes over.
          if (!signal.aborted && job?.stage === "installing") {
            setJob((prev) => prev && ({
              ...prev,
              running: false,
              stage: "restarting",
              message: "安装程序正在接管更新并重启 TokenPulse，请稍候…",
            }));
          }
        }
      }
      if (!signal.aborted) timer = window.setTimeout(poll, delay);
    };
    let timer = window.setTimeout(poll, delay);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [job?.running, job?.stage, restarting, stalled]);

  const checkNow = useCallback(async () => {
    setChecking(true);
    setStartError(null);
    try {
      const res = await fetchVersionCheck();
      setInfo(res);
    } finally {
      setChecking(false);
    }
  }, []);

  const runUpdate = useCallback(async () => {
    setStarting(true);
    setStartError(null);
    try {
      const st = await startInAppUpdate();
      setJob(st);
    } catch (err: unknown) {
      setStartError(err instanceof Error ? err.message : "启动更新失败");
    } finally {
      setStarting(false);
      setStalled(false);
    }
  }, []);

  const copyManualCommand = useCallback(() => {
    if (!job?.manualCommand) return;
    navigator.clipboard
      ?.writeText(job.manualCommand)
      .then(() => {
        setCmdCopied(true);
        toast.success("已复制手动安装命令");
        window.setTimeout(() => setCmdCopied(false), 1800);
      })
      .catch(() => {
        toast.error("复制命令失败，请手动选中复制");
      });
  }, [job?.manualCommand]);

  return {
    info,
    checking,
    job,
    isUpdating,
    stalled,
    resumePolling: () => setStalled(false),
    startError,
    cmdCopied,
    checkNow,
    runUpdate,
    copyManualCommand,
  };
}

function UpdateRecovery({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/45 pt-3">
      <p role="alert" className="text-xs text-warning">
        等待更新或重启超时。更新可能仍在进行，请重试检查状态，或关闭后再查看。
      </p>
      <Button variant="surface" onClick={onRetry}>重试检查状态</Button>
    </div>
  );
}

function UpdateProgressBox({
  job,
  cmdCopied,
  onCopyCmd,
  onRetry,
}: {
  job: UpdateJobState;
  cmdCopied: boolean;
  onCopyCmd: () => void;
  onRetry: () => void;
}) {
  const isError = job.stage === "error";
  const isManual = job.stage === "manual_install";
  const downloading = job.stage === "downloading";
  const pct = downloading ? Math.max(0, Math.min(100, job.percent)) : 100;

  return (
    <div
      role={isError ? "alert" : "status"}
      className={`mt-3 space-y-2.5 border-t border-border/45 pt-3 text-xs ${isError ? "text-destructive" : "text-foreground"}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="num font-medium">{job.message || "正在处理更新…"}</span>
        {downloading ? (
          <span className="num shrink-0 font-mono text-[11px] font-semibold text-primary">
            {pct}%
          </span>
        ) : null}
      </div>

      {job.running || downloading || job.stage === "verifying" || job.stage === "installing" ? (
        <div
          role="progressbar"
          aria-label={downloading ? "下载更新" : "正在处理更新"}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={downloading ? pct : undefined}
          className="tp-well-sub h-1.5 w-full overflow-hidden rounded-full"
        >
          <div
            className={`h-full origin-left rounded-full bg-primary transition-transform duration-300 ${downloading ? "" : "animate-pulse"}`}
            style={{ transform: `scaleX(${pct / 100})` }}
          />
        </div>
      ) : null}

      {isManual && job.manualCommand ? (
        <div className="space-y-2 pt-1">
          <div className="flex items-center gap-2">
            <code className="num min-w-0 flex-1 break-all font-mono text-[11px] text-foreground">
              {job.manualCommand}
            </code>
            <Button variant="surface" onClick={onCopyCmd}>
              {cmdCopied ? "已复制" : "复制命令"}
            </Button>
          </div>
        </div>
      ) : null}

      {isError ? (
        <div>
          <Button onClick={onRetry} className="text-destructive">重试更新</Button>
        </div>
      ) : null}
    </div>
  );
}

export function UpdatePanel({
  readOnly = false,
  compact = false,
}: {
  readOnly?: boolean;
  compact?: boolean;
}) {
  const [autoCheck, setAutoCheck] = useState<boolean>(getAutoCheckUpdates);
  const {
    info,
    checking,
    job,
    isUpdating,
    stalled,
    resumePolling,
    startError,
    cmdCopied,
    checkNow,
    runUpdate,
    copyManualCommand,
  } = useUpdateController();

  const currentVer = info?.currentVersion || getDesktopVersion();

  return (
    <div className={compact ? "space-y-3" : "space-y-4 p-4"}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/45 pb-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2">
            <span className="num font-mono text-[11.5px] font-medium text-foreground">
              当前版本 v{currentVer}
            </span>
          </div>
          <p className="text-[11.5px] leading-relaxed text-muted-foreground">
            自动检测 GitHub Releases，SHA-256 校验保护，支持软件内直接更新
          </p>
        </div>
        <Button
          variant="primary"
          size="lg"
          disabled={checking || isUpdating}
          onClick={() => void checkNow()}
        >
          {checking ? (
            <IconRefresh size={13} className="icon-spin" />
          ) : (
            <IconDownload size={13} />
          )}
          <span>{checking ? "检查中…" : "检查更新"}</span>
        </Button>
      </div>

      <div className="flex items-center justify-between gap-4">
        <div className="space-y-0.5">
          <div className="text-xs font-medium text-foreground">启动时自动检查更新</div>
          <div className="text-[11px] leading-[17px] text-muted-foreground">
            每 6 小时最多静默探测一次；完全离线运行可关闭
          </div>
        </div>
        <Switch
          checked={autoCheck}
          onCheckedChange={(next) => {
            setAutoCheck(next);
            setAutoCheckUpdates(next);
          }}
          aria-label="启动时自动检查更新"
        />
      </div>

      <AnimatedCollapse open={Boolean(info)}>
        {info ? (
          info.ok && info.latestVersion ? (
            info.hasUpdate ? (
              <div className="space-y-3 border-t border-border/45 pt-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="num rounded bg-primary px-2 py-0.5 text-[11px] font-semibold text-primary-foreground">
                      发现新版本 v{info.latestVersion}
                    </span>
                    {info.assetName ? (
                      <span className="num font-mono text-[11px] text-muted-foreground">
                        {info.assetName}
                        {info.assetSize ? ` (${formatBytes(info.assetSize)})` : ""}
                      </span>
                    ) : null}
                    <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success">
                      SHA-256 校验保护
                    </span>
                  </div>
                  <a
                    href={info.releaseUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={openExternalLink(info.releaseUrl)}
                    className="rounded text-[11px] text-primary underline hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    查看 Release 详情 →
                  </a>
                </div>

                {info.releaseNotes ? (
                  <div className="num max-h-56 select-text overflow-auto overscroll-contain pr-1">
                    <SafeMarkdown
                      text={info.releaseNotes}
                      className="space-y-1.5 text-[11.5px] leading-relaxed text-muted-foreground"
                    />
                  </div>
                ) : null}

                {readOnly && info.canAutoUpdate ? (
                  <p className="text-[11px] text-muted-foreground">
                    只读模式下暂不支持软件内自动更新，可前往 GitHub Releases 手动下载安装。
                  </p>
                ) : !readOnly && info.canAutoUpdate ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      variant="primary"
                      size="lg"
                      disabled={isUpdating}
                      onClick={() => void runUpdate()}
                    >
                      <IconDownload size={13} />
                      <span>
                        {isUpdating
                          ? "正在更新…"
                          : info.installStrategy === "deb_manual"
                            ? "下载并校验 .deb 更新包"
                            : "立即下载并自动更新"}
                      </span>
                    </Button>
                    <span className="text-[11px] text-muted-foreground">
                      {info.installStrategy === "windows_nsis"
                        ? "下载校验后自动静默升级并重启客户端（保留全部本地数据）"
                        : info.installStrategy === "linux_self_replace"
                          ? "下载校验后原子替换二进制并自动重启服务"
                          : "下载校验后生成安装命令"}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="flex items-center gap-2 border-t border-border/45 pt-3 text-xs">
                <IconCheck size={14} className="text-success" />
                <span className="font-medium text-success">当前已是最新版本</span>
                <a
                  href={info.releaseUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={openExternalLink(info.releaseUrl)}
                  className="ml-auto rounded text-[11px] text-muted-foreground underline hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  GitHub Releases
                </a>
              </div>
            )
          ) : (
            <div
              role="alert"
              className="num flex flex-wrap items-center justify-between gap-2 border-t border-border/45 pt-3 text-xs text-muted-foreground"
            >
              <span>无法连接 GitHub Releases（{info.error || "网络离线"}）</span>
              <Button variant="ghost" size="sm" disabled={checking} onClick={() => void checkNow()}>
                <IconRefresh size={11} className={checking ? "icon-spin" : ""} />
                <span>重试</span>
              </Button>
            </div>
          )
        ) : null}
      </AnimatedCollapse>

      {startError ? (
        <div role="alert" className="num border-t border-border/45 pt-3 text-xs text-destructive">
          {startError}
        </div>
      ) : null}

      {stalled ? <UpdateRecovery onRetry={resumePolling} /> : job && job.stage !== "idle" ? (
        <UpdateProgressBox
          job={job}
          cmdCopied={cmdCopied}
          onCopyCmd={copyManualCommand}
          onRetry={() => void runUpdate()}
        />
      ) : null}
    </div>
  );
}

export function UpdateModal({
  open,
  info,
  onClose,
}: {
  open: boolean;
  info: VersionCheckInfo | null;
  onClose: () => void;
}) {
  const { job, isUpdating, stalled, resumePolling, startError, cmdCopied, runUpdate, copyManualCommand } =
    useUpdateController(info);
  const closeDisabled = isUpdating && !stalled;

  if (!open || !info?.latestVersion) return null;

  return (
    <Modal
      ariaLabel={`发现新版本 v${info.latestVersion}`}
      onClose={onClose}
      closeDisabled={closeDisabled}
    >
      <div className="p-5">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="num text-base font-semibold text-foreground">
                发现新版本 v{info.latestVersion}
              </h2>
              <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success">
                SHA-256 校验
              </span>
            </div>
            <p className="num mt-1 text-xs text-muted-foreground">
              当前版本 <span className="font-mono">v{info.currentVersion}</span> → 最新版本{" "}
              <span className="font-mono font-medium text-foreground">v{info.latestVersion}</span>
              {info.assetName ? ` · ${info.assetName}` : ""}
              {info.assetSize ? ` (${formatBytes(info.assetSize)})` : ""}
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            disabled={closeDisabled}
            aria-label="关闭更新弹窗"
            onClick={onClose}
            className="h-7 w-7 justify-center px-0 text-muted-foreground hover:text-foreground"
          >
            <IconClose size={15} />
          </Button>
        </div>

        {info.releaseNotes ? (
          <div className="num mt-3 max-h-64 select-text overflow-auto overscroll-contain border-t border-border/45 pt-3 pr-1">
            <SafeMarkdown
              text={info.releaseNotes}
              className="space-y-1.5 text-xs leading-relaxed text-muted-foreground"
            />
          </div>
        ) : null}

        {startError ? (
          <div role="alert" className="num mt-3 border-t border-border/45 pt-3 text-xs text-destructive">
            {startError}
          </div>
        ) : null}

        {stalled ? <UpdateRecovery onRetry={resumePolling} /> : job && job.stage !== "idle" ? (
          <UpdateProgressBox
            job={job}
            cmdCopied={cmdCopied}
            onCopyCmd={copyManualCommand}
            onRetry={() => void runUpdate()}
          />
        ) : null}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border/45 pt-3">
          <a
            href={info.releaseUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={openExternalLink(info.releaseUrl)}
            className="rounded text-xs text-muted-foreground underline hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            在 GitHub 查看完整更新说明
          </a>
          <div className="flex items-center gap-2">
            <Button variant="surface" size="lg" disabled={closeDisabled} onClick={onClose}>
              {stalled ? "关闭" : "稍后再说"}
            </Button>
            {info.canAutoUpdate ? (
              <Button variant="primary" size="lg" disabled={isUpdating} onClick={() => void runUpdate()}>
                <IconDownload size={13} />
                <span>
                  {isUpdating
                    ? "正在更新…"
                    : info.installStrategy === "deb_manual"
                      ? "下载更新包"
                      : "立即下载并更新"}
                </span>
              </Button>
            ) : (
              <a
                href={info.releaseUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={openExternalLink(info.releaseUrl)}
                className="tp-tool-btn inline-flex h-8 items-center gap-1.5 px-3 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                data-variant="primary"
              >
                前往下载
              </a>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
