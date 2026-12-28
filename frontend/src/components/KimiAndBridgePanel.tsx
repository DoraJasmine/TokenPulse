import { useCallback, useEffect, useState } from "react";
import { fetchJson } from "../lib/api";
import { fmtFullTime, fmtInt } from "../lib/format";
import { AnimatedCollapse } from "./AnimatedCollapse";
import { Button } from "./Button";
import { EmptyState } from "./EmptyState";
import { SingleSelect } from "./FilterDropdown";
import { Input } from "./Input";
import { MiddleTruncate } from "./MiddleTruncate";
import { Modal } from "./Modal";
import { SettingRow } from "./SettingRow";
import { Switch } from "./Switch";
import { IconChevronDown, IconClose, IconDatabase, IconRefresh } from "./Icons";

interface CcSwitchSettings {
  enabled: boolean;
  dbPath: string;
  intervalSec: number;
  includeLocal: boolean;
  allowCoexist: boolean;
}

interface BridgedDeviceStat {
  provider: string;
  appType: string;
  rows: number;
  latestAt: number;
}

interface BridgeStatus {
  dbPath: string;
  dbExists: boolean;
  doraBridgeRows: number;
  remoteSyncRows: number;
  ledgerRows: number;
  conflictDetected: boolean;
  connectedPeers?: number;
  lastSyncAt?: number | null;
  lastError?: string | null;
  lastSummary?: string | null;
  bridgedDevices?: BridgedDeviceStat[];
  watermarks?: Record<string, number>;
  settings?: CcSwitchSettings;
}

const INTERVAL_OPTIONS = [
  { value: "60", label: "每 1 分钟" },
  { value: "180", label: "每 3 分钟" },
  { value: "300", label: "每 5 分钟（默认）" },
  { value: "900", label: "每 15 分钟" },
  { value: "1800", label: "每 30 分钟" },
  { value: "3600", label: "每 1 小时" },
];

export function KimiAndBridgePanel({ readOnly }: { readOnly: boolean }) {
  const [bridge, setBridge] = useState<BridgeStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [showMaintenance, setShowMaintenance] = useState(false);

  // Persisted bridge settings
  const [bridgeEnabled, setBridgeEnabled] = useState(false);
  const [bridgeDbPath, setBridgeDbPath] = useState("");
  const [bridgeIntervalSec, setBridgeIntervalSec] = useState("300");
  const [includeLocal, setIncludeLocal] = useState(false);
  const [allowCoexist, setAllowCoexist] = useState(false);

  // Confirmation modal for destructive maintenance actions
  const [confirmAction, setConfirmAction] = useState<{
    title: string;
    desc: string;
    confirmLabel: string;
    run: () => Promise<void>;
  } | null>(null);

  const loadBridge = useCallback(() => {
    setReloadSeq((seq) => seq + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoadingStatus(true);
    fetchJson<BridgeStatus>("/api/ccswitch/status", { signal: controller.signal })
      .then((st) => {
        if (controller.signal.aborted) return;
        setBridge(st);
        setLoadError(null);
        setLoadingStatus(false);
        if (st.settings) {
          setBridgeEnabled(st.settings.enabled);
          setBridgeDbPath(st.settings.dbPath);
          const sec = st.settings.intervalSec || 300;
          setBridgeIntervalSec(String(sec));
          setIncludeLocal(st.settings.includeLocal);
          setAllowCoexist(st.settings.allowCoexist);
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(err instanceof Error && err.message ? err.message : "加载桥接状态失败");
        setLoadingStatus(false);
      });
    return () => controller.abort();
  }, [reloadSeq]);


  const handleSaveBridgeSettings = async () => {
    const interval = Math.round(Number(bridgeIntervalSec));
    if (!Number.isFinite(interval) || interval < 30 || interval > 86400) {
      setNotice({ kind: "error", text: "同步间隔需在 30 ~ 86400 秒之间" });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      await fetchJson("/api/ccswitch/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: bridgeEnabled,
          dbPath: bridgeDbPath.trim(),
          intervalSec: interval,
          includeLocal,
          allowCoexist,
        }),
      });
      loadBridge();
      setNotice({ kind: "ok", text: "已保存 CC Switch 桥接配置，后台调度策略已立即生效。" });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `保存桥接配置失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleBridgeSync = async () => {
    setBusy(true);
    setSyncing(true);
    setNotice(null);
    try {
      const report = await fetchJson<{
        paused: boolean;
        pauseReason?: string | null;
        inserted: number;
        updated: number;
        skippedUnchanged: number;
        skippedArchived: number;
        skippedWatermark?: number;
        peerRows?: number;
        localRows?: number;
      }>("/api/ccswitch/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dbPath: bridgeDbPath.trim() || undefined,
          allowCoexist,
          includeLocal,
        }),
      });
      loadBridge();
      if (report.paused) {
        setNotice({
          kind: "error",
          text: "桥接已自动暂停：检测到 CC Switch 中已有 remote_sync 历史行。如需继续，请开启下方「允许与 remote_sync 按水位线共存」。",
        });
      } else {
        setNotice({
          kind: "ok",
          text: `同步完成（远程 ${fmtInt(report.peerRows ?? 0)} 条 / 本机 ${fmtInt(report.localRows ?? 0)} 条）：新增 ${fmtInt(report.inserted)}、更新 ${fmtInt(report.updated)}、未变 ${fmtInt(report.skippedUnchanged)}、归档跳过 ${fmtInt(report.skippedArchived)}、水位线跳过 ${fmtInt(report.skippedWatermark ?? 0)}`,
        });
      }
    } catch (err: unknown) {
      loadBridge();
      setNotice({
        kind: "error",
        text: `桥接同步失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
      setSyncing(false);
    }
  };

  const handleWatermarkReset = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetchJson<{ cleared: number }>("/api/ccswitch/watermark-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      });
      loadBridge();
      setNotice({
        kind: "ok",
        text: `已清空 ${fmtInt(res.cleared)} 条本地账本缓存（未修改 cc-switch.db 中的已有数据）。`,
      });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `重置账本失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleBridgeReset = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetchJson<{ removed: number }>("/api/ccswitch/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirm: true,
          dbPath: bridgeDbPath.trim() || undefined,
        }),
      });
      loadBridge();
      setNotice({
        kind: "ok",
        text: `已清理 ${fmtInt(res.removed)} 条桥接记录并重置账本（CC Switch 原生数据与 remote_sync 保持完好）。`,
      });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `清理桥接数据失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const intervalSelectOptions = INTERVAL_OPTIONS.some((o) => o.value === bridgeIntervalSec)
    ? INTERVAL_OPTIONS
    : [{ value: bridgeIntervalSec, label: `每 ${bridgeIntervalSec} 秒` }, ...INTERVAL_OPTIONS];

  const savedSettings = bridge?.settings;
  const bridgeDirty = Boolean(
    savedSettings &&
      (bridgeEnabled !== savedSettings.enabled ||
        bridgeDbPath.trim() !== savedSettings.dbPath.trim() ||
        bridgeIntervalSec !== String(savedSettings.intervalSec || 300) ||
        includeLocal !== savedSettings.includeLocal ||
        allowCoexist !== savedSettings.allowCoexist),
  );

  const resetBridgeDraft = () => {
    if (!savedSettings) return;
    setBridgeEnabled(savedSettings.enabled);
    setBridgeDbPath(savedSettings.dbPath);
    setBridgeIntervalSec(String(savedSettings.intervalSec || 300));
    setIncludeLocal(savedSettings.includeLocal);
    setAllowCoexist(savedSettings.allowCoexist);
    setNotice(null);
  };

  const bridgedDevices = bridge?.bridgedDevices ?? [];
  const watermarks = bridge?.watermarks ? Object.entries(bridge.watermarks) : [];
  const syncDisabledReason = readOnly
    ? "只读模式下不可执行同步"
    : !bridge?.dbExists
      ? "未检测到 cc-switch.db，请先确认数据库路径"
      : undefined;

  return (
    <div className="space-y-4">
      {notice ? (
        <div
          role={notice.kind === "error" ? "alert" : "status"}
          className={`flex items-center justify-between gap-2 rounded-lg border px-4 py-2.5 text-xs ${
            notice.kind === "error"
              ? "border-destructive/40 bg-destructive/10 text-destructive"
              : "border-success/40 bg-success/10 text-success"
          }`}
        >
          <span className="num">{notice.text}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setNotice(null)}
            className="shrink-0 opacity-75 hover:opacity-100"
          >
            <IconClose size={12} />
          </button>
        </div>
      ) : null}

      {loadError && !bridge ? (
        <EmptyState
          size="card"
          icon={<IconDatabase size={18} />}
          title={`加载 CC Switch 桥接状态失败：${loadError}`}
          action={
            <Button variant="surface" size="sm" disabled={loadingStatus} onClick={loadBridge}>
              <IconRefresh size={12} className={loadingStatus ? "icon-spin" : ""} />
              <span>重试</span>
            </Button>
          }
        />
      ) : null}

      {loadError && bridge ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
        >
          <span>刷新 CC Switch 桥接状态失败：{loadError}</span>
          <Button variant="surface" size="sm" disabled={loadingStatus} onClick={loadBridge}>
            重试
          </Button>
        </div>
      ) : null}

      {/* Status Overview Card */}
      {bridge || !loadError ? (
      <section className="tp-well space-y-4 p-4 text-xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="t-set-group">数据库与同步状态</h2>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  loadError
                    ? "bg-destructive/15 text-destructive"
                    : loadingStatus && !bridge
                      ? "bg-secondary text-muted-foreground"
                      : bridge?.dbExists
                        ? "bg-success/15 text-success"
                        : "bg-secondary text-muted-foreground"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    loadError
                      ? "bg-destructive"
                      : loadingStatus && !bridge
                        ? "bg-muted-foreground/60"
                        : bridge?.dbExists
                          ? "bg-success"
                          : "bg-muted-foreground/60"
                  }`}
                />
                {loadError
                  ? "状态加载失败"
                  : loadingStatus && !bridge
                    ? "正在检测 cc-switch.db…"
                    : bridge?.dbExists
                      ? "已检测到 cc-switch.db"
                      : "未检测到 cc-switch.db"}
              </span>
              {bridgeEnabled ? (
                <span className="rounded-full bg-primary/12 px-2 py-0.5 text-[11px] font-medium text-primary">
                  自动桥接运行中
                </span>
              ) : null}
            </div>
            <MiddleTruncate
              as="p"
              text={bridge?.dbPath ?? "~/.cc-switch/cc-switch.db"}
              maxChars={60}
              className="mt-1 font-mono text-[11px] text-muted-foreground"
            />
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="surface"
              size="lg"
              disabled={busy || loadingStatus}
              onClick={loadBridge}
              title="刷新桥接状态"
            >
              <IconRefresh size={13} className={syncing || loadingStatus ? "icon-spin" : ""} />
              <span>刷新状态</span>
            </Button>
            <Button
              variant="primary"
              size="lg"
              disabled={readOnly || busy || !bridge?.dbExists}
              title={syncDisabledReason}
              onClick={handleBridgeSync}
            >
              <IconRefresh size={13} className={syncing ? "icon-spin" : ""} />
              <span>{syncing ? "正在同步…" : "立即同步"}</span>
            </Button>
          </div>
        </div>

        {/* 4-column transparent KPI strip */}
        <dl className="grid grid-cols-2 divide-border/50 border-t border-border/50 pt-3.5 sm:grid-cols-4 sm:divide-x">
          <div className="min-w-0 py-1 pr-3">
            <dt className="text-[11px] text-muted-foreground">已桥接记录</dt>
            <dd className="mt-0.5 text-base font-semibold text-foreground num">
              {fmtInt(bridge?.doraBridgeRows ?? 0)}
            </dd>
            <div className="t-micro mt-0.5">data_source = dora_bridge</div>
          </div>
          <div className="min-w-0 py-1 pl-3 pr-3">
            <dt className="text-[11px] text-muted-foreground">已启用远程设备</dt>
            <dd className="mt-0.5 text-base font-semibold text-foreground num">
              {fmtInt(bridge?.connectedPeers ?? 0)}
            </dd>
            <div className="t-micro mt-0.5">逐笔同步近 7 天 + 历史按日</div>
          </div>
          <div className="min-w-0 py-1 pr-3 sm:pl-3">
            <dt className="text-[11px] text-muted-foreground">幂等账本缓存</dt>
            <dd className="mt-0.5 text-base font-semibold text-foreground num">
              {fmtInt(bridge?.ledgerRows ?? 0)}
            </dd>
            <div className="t-micro mt-0.5">防重复写入与归档复活</div>
          </div>
          <div className="min-w-0 py-1 pl-3">
            <dt className="text-[11px] text-muted-foreground">上次同步</dt>
            <dd className="mt-0.5 truncate text-xs font-semibold text-foreground num">
              {bridge?.lastSyncAt ? fmtFullTime(bridge.lastSyncAt * 1000) : "尚未执行"}
            </dd>
            <div className="t-micro mt-0.5 truncate">
              {bridge?.lastError
                ? "上次执行出现错误"
                : bridge?.lastSummary || "等待首次同步"}
            </div>
          </div>
        </dl>

        {/* Last error banner */}
        {bridge?.lastError ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[11px] text-destructive">
            <span className="font-medium">最近同步报错：</span>
            <span className="font-mono break-all">{bridge.lastError}</span>
          </div>
        ) : null}

        {/* Historical remote_sync info or active conflict protection banner */}
        {bridge?.conflictDetected ? (
          <div
            role="alert"
            className={`border-t border-border/50 pt-3 text-[11px] ${allowCoexist ? "text-muted-foreground" : "text-warning"}`}
          >
            <div>
              检测到 <code className="font-mono">remote_sync</code> 正在活跃写入（共{" "}
              <span className="font-semibold num">{fmtInt(bridge.remoteSyncRows)}</span> 条）。
              {allowCoexist
                ? "已开启共存保护，早于各工具水位线的记录会自动跳过。"
                : "为防止实时并发重复写入，默认暂停桥接；如需同时运行，请开启下方「允许与 remote_sync 实时共存」。"}
            </div>
            {watermarks.length > 0 ? (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] opacity-85">工具水位线：</span>
                {watermarks.map(([tool, ts]) => (
                  <span
                    key={tool}
                    className="rounded bg-background/70 px-1.5 py-0.5 font-mono text-[10px] text-foreground num"
                  >
                    {tool}: {fmtFullTime(ts * 1000)}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : (bridge?.remoteSyncRows ?? 0) > 0 ? (
          <div className="border-t border-border/50 pt-3 text-[11px] text-muted-foreground">
            <div>
              检测到 CC Switch 数据库中存在{" "}
              <span className="font-medium text-foreground num">{fmtInt(bridge?.remoteSyncRows ?? 0)}</span>{" "}
              条历史 <code className="font-mono">remote_sync</code> 存档（当前无活跃写入）。TokenPulse 会自动按各工具水位线跳过旧区间并安全同步新记录，不会重复计数。
            </div>
            {watermarks.length > 0 ? (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <span className="text-[10px]">历史水位线：</span>
                {watermarks.map(([tool, ts]) => (
                  <span
                    key={tool}
                    className="rounded bg-background/70 px-1.5 py-0.5 font-mono text-[10px] text-foreground num"
                  >
                    {tool}: {fmtFullTime(ts * 1000)}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Bridged device breakdown */}
        {bridgedDevices.length > 0 ? (
          <div className="space-y-2 border-t border-border/50 pt-3">
            <div className="flex items-center justify-between">
              <span className="num text-xs font-medium text-foreground">
                CC Switch 中已写入的桥接来源（{bridgedDevices.length}）
              </span>
              <span className="text-[11px] text-muted-foreground">按最近记录时间排序</span>
            </div>
            <ul className="divide-y divide-border/45">
              {bridgedDevices.map((item) => (
                <li
                  key={`${item.provider}:${item.appType}`}
                  className="flex items-center justify-between gap-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-foreground">{item.provider}</div>
                    <div className="t-micro mt-0.5 num">
                      最近：{item.latestAt > 0 ? fmtFullTime(item.latestAt * 1000) : "—"}
                    </div>
                  </div>
                  <span className="shrink-0 font-medium text-foreground num">
                    {fmtInt(item.rows)} 条
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>
      ) : null}

      {/* Bridge Configuration Card */}
      <section className="tp-well space-y-4 p-4 text-xs">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="t-set-group">桥接策略与配置</h2>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              近 7 天按单次请求明细写入，更早历史按日汇总补齐，与 CC Switch 净输入口径保持一致。修改以下开关或路径后需点击「保存配置」生效。
            </p>
          </div>
          {bridgeDirty ? (
            <span className="rounded bg-warning/15 px-2 py-0.5 text-[11px] font-medium text-warning">
              有未保存修改
            </span>
          ) : null}
        </div>

        <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              cc-switch.db 路径（留空自动探测默认位置）
            </span>
            <Input
              inputSize="lg"
              mono
              type="text"
              disabled={readOnly || busy}
              spellCheck={false}
              autoComplete="off"
              value={bridgeDbPath}
              onChange={(e) => setBridgeDbPath(e.target.value)}
              placeholder="~/.cc-switch/cc-switch.db"
            />
          </label>
          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">后台自动同步间隔</span>
            <SingleSelect
              ariaLabel="后台自动同步间隔"
              disabled={readOnly || busy}
              value={bridgeIntervalSec}
              onChange={setBridgeIntervalSec}
              options={intervalSelectOptions}
              className="num h-8 w-full"
            />
          </div>
        </div>

        <div className="divide-y divide-border/50 border-t border-border/50">
          <SettingRow
            title="启用后台定时桥接"
            description="按上方间隔自动将远程设备的增量请求幂等写入 cc-switch.db"
            disabledReason={readOnly ? "只读模式下不可修改桥接配置" : undefined}
            control={
              <Switch
                disabled={readOnly || busy}
                checked={bridgeEnabled}
                onCheckedChange={setBridgeEnabled}
                aria-label="启用后台定时桥接"
              />
            }
          />
          <SettingRow
            title="同时桥接本机记录"
            description="默认关闭：CC Switch 已原生扫描本机日志，仅桥接远程设备可避免重复计数"
            control={
              <Switch
                disabled={readOnly || busy}
                checked={includeLocal}
                onCheckedChange={setIncludeLocal}
                aria-label="同时桥接本机记录"
              />
            }
          />
          <SettingRow
            title="允许与 remote_sync 按水位线共存"
            description="开启后仅写入晚于各工具 remote_sync 水位线的新记录，避免历史重复"
            control={
              <Switch
                disabled={readOnly || busy}
                checked={allowCoexist}
                onCheckedChange={setAllowCoexist}
                aria-label="允许与 remote_sync 按水位线共存"
              />
            }
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="lg"
              disabled={readOnly || busy || (Boolean(savedSettings) && !bridgeDirty)}
              title={
                readOnly
                  ? "只读模式下不可保存"
                  : savedSettings && !bridgeDirty
                    ? "当前配置未改动"
                    : undefined
              }
              onClick={handleSaveBridgeSettings}
            >
              保存配置
            </Button>
            {bridgeDirty ? (
              <Button variant="ghost" size="lg" disabled={busy} onClick={resetBridgeDraft}>
                放弃修改
              </Button>
            ) : null}
          </div>

          <Button
            variant="ghost"
            size="lg"
            aria-expanded={showMaintenance}
            onClick={() => setShowMaintenance((v) => !v)}
          >
            <IconChevronDown
              size={13}
              className={`motion-safe:transition-transform motion-safe:duration-200 ${
                showMaintenance ? "rotate-180" : ""
              }`}
            />
            <span>{showMaintenance ? "收起维护与重置" : "维护与重置选项"}</span>
          </Button>
        </div>

        <AnimatedCollapse open={showMaintenance}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/50 pt-3">
            <div className="max-w-[600px] text-[11px] text-muted-foreground">
              若桥接后未看到预期数据或需重新全量比对，可重置本地账本；清理操作仅移除{" "}
              <code className="font-mono">dora_bridge</code> 记录，绝不触碰 CC Switch 原生数据。
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="surface"
                size="lg"
                disabled={readOnly || busy}
                title={readOnly ? "只读模式下不可重置账本" : undefined}
                onClick={() =>
                  setConfirmAction({
                    title: "确认重置本地账本缓存？",
                    desc: "将清空 TokenPulse 本地幂等账本（不修改 cc-switch.db 中的已有数据），下次同步将重新比对并补写。",
                    confirmLabel: "确认重置",
                    run: handleWatermarkReset,
                  })
                }
              >
                仅重置本地账本
              </Button>
              <Button
                variant="danger"
                size="lg"
                disabled={readOnly || busy}
                title={readOnly ? "只读模式下不可清理数据" : undefined}
                onClick={() =>
                  setConfirmAction({
                    title: "确认清理桥接数据并重置账本？",
                    desc: "将从 cc-switch.db 删除所有 data_source='dora_bridge' 记录并清空本地账本（不会触及 CC Switch 原生与 remote_sync 数据）。",
                    confirmLabel: "确认清理",
                    run: handleBridgeReset,
                  })
                }
              >
                清理 dora_bridge 数据
              </Button>
            </div>
          </div>
        </AnimatedCollapse>
      </section>

      {confirmAction ? (
        <Modal
          labelledBy="bridge-confirm-title"
          describedBy="bridge-confirm-description"
          onClose={() => setConfirmAction(null)}
          closeDisabled={busy}
          widthClassName="max-w-md"
          panelClassName="p-5 text-xs"
        >
          <div>
            <h3 id="bridge-confirm-title" className="text-sm font-semibold text-foreground">{confirmAction.title}</h3>
            <p id="bridge-confirm-description" className="mt-2 leading-relaxed text-muted-foreground">{confirmAction.desc}</p>
            <div className="mt-4 flex justify-end gap-2">
              <Button
                variant="surface"
                size="lg"
                disabled={busy}
                onClick={() => setConfirmAction(null)}
              >
                取消
              </Button>
              <Button
                variant="danger"
                size="lg"
                disabled={busy}
                onClick={() => {
                  const fn = confirmAction.run;
                  setConfirmAction(null);
                  void fn();
                }}
              >
                {confirmAction.confirmLabel}
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
