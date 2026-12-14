import { useCallback, useEffect, useState } from "react";
import {
  fetchUpdateStatus,
  fetchVersionCheck,
  formatBytes,
  getAutoCheckUpdates,
  getCachedVersionCheck,
  setAutoCheckUpdates,
  startInAppUpdate,
  UPDATE_INFO_EVENT,
  type UpdateJobState,
  type VersionCheckInfo,
} from "../lib/updater";
import { getDesktopVersion } from "../lib/desktop";
import { Switch } from "./Switch";
import { IconCheck, IconClose, IconDownload, IconRefresh } from "./Icons";

function useUpdateController(initialInfo?: VersionCheckInfo | null) {
  const [info, setInfo] = useState<VersionCheckInfo | null>(
    () => initialInfo ?? getCachedVersionCheck(),
  );
  const [checking, setChecking] = useState(false);
  const [job, setJob] = useState<UpdateJobState | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [cmdCopied, setCmdCopied] = useState(false);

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

  // Load any in-flight update job on mount
  useEffect(() => {
    fetchUpdateStatus()
      .then((st) => {
        if (st.stage !== "idle") setJob(st);
      })
      .catch(() => {});
  }, []);

  // Poll live download/install progress while running
  useEffect(() => {
    if (!job?.running) return undefined;
    let active = true;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      fetchUpdateStatus()
        .then((next) => {
          if (active) setJob(next);
        })
        .catch(() => {
          // Server may have exited to apply the update
          if (active) {
            setJob((prev) =>
              prev && (prev.stage === "installing" || prev.stage === "restarting")
                ? {
                    ...prev,
                    running: false,
                    stage: "restarting",
                    message: "安装程序正在接管更新并重启 TokenPulse，请稍候…",
                  }
                : prev,
            );
          }
        });
    }, 500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [job?.running]);

  // When restarting (e.g. WSL2 / Web UI), poll /api/health and auto-reload once back online
  useEffect(() => {
    if (job?.stage !== "restarting") return undefined;
    let active = true;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      fetch("/api/health", { cache: "no-store" })
        .then((r) => {
          if (active && r.ok) {
            window.location.reload();
          }
        })
        .catch(() => {
          /* still restarting */
        });
    }, 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [job?.stage]);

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
    }
  }, []);

  const copyManualCommand = useCallback(() => {
    if (!job?.manualCommand) return;
    navigator.clipboard
      ?.writeText(job.manualCommand)
      .then(() => {
        setCmdCopied(true);
        window.setTimeout(() => setCmdCopied(false), 1800);
      })
      .catch(() => {});
  }, [job?.manualCommand]);

  return {
    info,
    checking,
    job,
    starting,
    startError,
    cmdCopied,
    checkNow,
    runUpdate,
    copyManualCommand,
  };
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
  const isRestarting = job.stage === "restarting";
  const isManual = job.stage === "manual_install";
  const isDone = job.stage === "done";

  return (
    <div
      role={isError ? "alert" : "status"}
      className={`mt-3 space-y-2.5 rounded-md border p-3 text-xs ${
        isError
          ? "border-destructive/40 bg-destructive/10 text-destructive"
          : isRestarting || isDone || isManual
            ? "border-success/40 bg-success/10 text-foreground"
            : "border-primary/35 bg-primary/5 text-foreground"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{job.message || "正在处理更新…"}</span>
        {job.stage === "downloading" ? (
          <span className="num shrink-0 font-mono text-[11px] font-semibold text-primary">
            {job.percent}%
          </span>
        ) : null}
      </div>

      {job.running || job.stage === "downloading" || job.stage === "verifying" || job.stage === "installing" ? (
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
          <div
            className={`h-full rounded-full transition-all duration-300 ${
              job.stage === "verifying" || job.stage === "installing"
                ? "w-full animate-pulse bg-primary"
                : "bg-primary"
            }`}
            style={
              job.stage === "downloading"
                ? { width: `${Math.max(4, Math.min(100, job.percent))}%` }
                : undefined
            }
          />
        </div>
      ) : null}

      {isManual && job.manualCommand ? (
        <div className="space-y-2 pt-1">
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 break-all rounded bg-background/85 px-2.5 py-1.5 font-mono text-[11px] text-foreground">
              {job.manualCommand}
            </code>
            <button
              type="button"
              onClick={onCopyCmd}
              className="h-7 shrink-0 rounded border border-border bg-card px-2.5 text-[11px] font-medium text-foreground hover:bg-secondary"
            >
              {cmdCopied ? "已复制" : "复制命令"}
            </button>
          </div>
        </div>
      ) : null}

      {isError ? (
        <div>
          <button
            type="button"
            onClick={onRetry}
            className="h-7 rounded border border-destructive/40 bg-card px-2.5 text-[11px] font-medium text-destructive hover:bg-destructive/10"
          >
            重试更新
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function UpdatePanel({ readOnly = false }: { readOnly?: boolean }) {
  const [autoCheck, setAutoCheck] = useState<boolean>(getAutoCheckUpdates);
  const {
    info,
    checking,
    job,
    starting,
    startError,
    cmdCopied,
    checkNow,
    runUpdate,
    copyManualCommand,
  } = useUpdateController();

  const currentVer = info?.currentVersion || getDesktopVersion();
  const isUpdating = Boolean(starting || job?.running || job?.stage === "restarting");

  return (
    <div className="space-y-4 p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground">软件更新</span>
            <span className="num rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
              当前 v{currentVer}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            从官方 GitHub Releases 检查更新，支持软件内一键下载、SHA-256 强制校验并自动安装重启
          </p>
        </div>
        <button
          type="button"
          disabled={checking || isUpdating}
          onClick={() => void checkNow()}
          className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-border bg-card px-3.5 text-xs font-medium text-foreground hover:bg-secondary disabled:opacity-45"
        >
          <IconRefresh size={13} className={checking ? "icon-spin" : ""} />
          <span>{checking ? "检查中…" : "检查更新"}</span>
        </button>
      </div>

      <div className="flex items-center justify-between gap-4 rounded-md border border-border/60 bg-secondary/25 px-3.5 py-2.5">
        <div className="space-y-0.5">
          <div className="text-xs font-medium text-foreground">启动时自动检查更新</div>
          <div className="text-[11px] text-muted-foreground">
            每 6 小时最多静默探测一次 GitHub Releases；如需完全离线运行可关闭此开关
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

      {info ? (
        info.ok && info.latestVersion ? (
          info.hasUpdate ? (
            <div className="space-y-3 rounded-lg border border-primary/35 bg-primary/5 p-4 text-xs">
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
                  className="text-[11px] text-primary underline hover:opacity-80"
                >
                  查看 Release 详情 →
                </a>
              </div>

              {info.releaseNotes ? (
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-border/60 bg-background/80 p-3 font-sans text-[11px] leading-relaxed text-muted-foreground">
                  {info.releaseNotes}
                </pre>
              ) : null}

              {!readOnly && info.canAutoUpdate ? (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={isUpdating}
                    onClick={() => void runUpdate()}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
                  >
                    <IconDownload size={13} />
                    <span>
                      {isUpdating
                        ? "正在更新…"
                        : info.installStrategy === "deb_manual"
                          ? "下载并校验 .deb 更新包"
                          : "立即下载并自动更新"}
                    </span>
                  </button>
                  <span className="text-[11px] text-muted-foreground">
                    {info.installStrategy === "windows_nsis"
                      ? "下载校验后自动静默升级并重启客户端（保留全部本地数据）"
                      : info.installStrategy === "linux_self_replace"
                        ? "下载校验后原子替换二进制并自动重启服务"
                        : "下载校验后生成一键安装命令"}
                  </span>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-md border border-border/60 bg-secondary/35 px-3 py-2 text-xs">
              <IconCheck size={14} className="text-success" />
              <span className="num text-success font-medium">当前 v{info.currentVersion} 已是最新版本</span>
              <a
                href={info.releaseUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="ml-auto text-[11px] text-muted-foreground underline hover:text-foreground"
              >
                GitHub Releases
              </a>
            </div>
          )
        ) : (
          <div role="alert" className="rounded-md border border-border/60 bg-secondary/35 px-3 py-2 text-xs text-muted-foreground">
            无法连接 GitHub Releases（{info.error || "离线"}）
          </div>
        )
      ) : null}

      {startError ? (
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {startError}
        </div>
      ) : null}

      {job && job.stage !== "idle" ? (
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
  const { job, starting, startError, cmdCopied, runUpdate, copyManualCommand } =
    useUpdateController(info);

  const isUpdating = Boolean(starting || job?.running || job?.stage === "restarting");

  useEffect(() => {
    if (!open || isUpdating) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, isUpdating, onClose]);

  if (!open || !info || !info.latestVersion) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`发现新版本 v${info.latestVersion}`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isUpdating) onClose();
      }}
    >
      <div className="w-full max-w-lg rounded-xl border border-border bg-card p-5 shadow-panel">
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
          <button
            type="button"
            disabled={isUpdating}
            aria-label="关闭更新弹窗"
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-40"
          >
            <IconClose size={15} />
          </button>
        </div>

        {info.releaseNotes ? (
          <pre className="mt-3 max-h-56 overflow-auto whitespace-pre-wrap rounded-lg border border-border/70 bg-secondary/30 p-3 font-sans text-xs leading-relaxed text-muted-foreground">
            {info.releaseNotes}
          </pre>
        ) : null}

        {startError ? (
          <div role="alert" className="mt-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {startError}
          </div>
        ) : null}

        {job && job.stage !== "idle" ? (
          <UpdateProgressBox
            job={job}
            cmdCopied={cmdCopied}
            onCopyCmd={copyManualCommand}
            onRetry={() => void runUpdate()}
          />
        ) : null}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
          <a
            href={info.releaseUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-xs text-muted-foreground underline hover:text-foreground"
          >
            在 GitHub 查看完整更新说明
          </a>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={isUpdating}
              onClick={onClose}
              className="h-8 rounded-md border border-border bg-card px-3 text-xs text-foreground hover:bg-secondary disabled:opacity-40"
            >
              稍后再说
            </button>
            {info.canAutoUpdate ? (
              <button
                type="button"
                disabled={isUpdating}
                onClick={() => void runUpdate()}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
              >
                <IconDownload size={13} />
                <span>
                  {isUpdating
                    ? "正在更新…"
                    : info.installStrategy === "deb_manual"
                      ? "下载更新包"
                      : "立即下载并更新"}
                </span>
              </button>
            ) : (
              <a
                href={info.releaseUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground hover:opacity-90"
              >
                前往下载
              </a>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
