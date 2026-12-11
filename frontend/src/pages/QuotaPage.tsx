import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { IconClose, IconRefresh } from "../components/Icons";
import { ProviderMark } from "../components/ProviderMark";
import { NativeSelect, SegmentedTabs } from "../components/SegmentedControl";
import { fetchSettings, saveAppSettings } from "../lib/api";
import { fmtFullTime, fmtMoney, fmtShortTime, fmtTokensCompact } from "../lib/format";
import {
  CACHE_TARGETS,
  calibrateQuota,
  clampQuotaPercent,
  fetchQuota,
  fetchQuotaHistory,
  fetchQuotaSamples,
  isQuotaCardHidden,
  overviewEstimate,
  quotaError,
  quotaMessage,
  quotaPercent,
  quotaWindowLabel,
  setQuotaCardVisible,
} from "../lib/quota";
import type {
  CalibrationAction,
  CapacityTarget,
  ProviderQuota,
  QuotaHours,
  QuotaSample,
  QuotaSnapshot,
  QuotaWindow,
} from "../lib/quota";
import type { AppSettingsPatchPayload, AppSettingsRedacted, Currency } from "../types";

type MoneyDisplay = { currency: Currency; fxRate: number };
type QuotaProps = MoneyDisplay & { readOnly: boolean };
type SaveSettings = (patch: AppSettingsPatchPayload, refresh?: boolean) => Promise<boolean>;

const PANEL = "rounded-lg border border-border/70 bg-card/80 p-4 shadow-card";
const BUTTON = "inline-flex min-h-8 items-center justify-center gap-1.5 rounded-md border border-border/80 bg-card px-2.5 py-1 text-xs transition-colors hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-45";
const INPUT = "h-8 min-w-0 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground outline-none focus:border-primary disabled:opacity-45";
const CELL = "whitespace-nowrap px-2.5 py-2 text-left";
const RECORD_PAGE = 20;

function useQuotaRequest<T>(load: (signal: AbortSignal) => Promise<T>, fallback: string, revision?: string) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    load: typeof load;
    revision?: string;
    attempt: number;
    data: T | null;
    error: string | null;
  } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ load, revision, attempt, data, error: null });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setState((previous) => ({
            load, revision, attempt, data: previous?.data ?? null, error: quotaError(error, fallback),
          }));
        }
      },
    );
    return () => controller.abort();
  }, [attempt, fallback, load, revision]);
  const loading = !state || state.load !== load || state.revision !== revision || state.attempt !== attempt;
  return {
    data: state?.data ?? null,
    error: loading ? null : state.error,
    loading,
    retry: () => setAttempt((value) => value + 1),
  };
}

function useQuotaSnapshot() {
  const [request, setRequest] = useState({ refresh: false });
  const load = useCallback((signal: AbortSignal) => fetchQuota(request.refresh, signal), [request]);
  useEffect(() => {
    const timer = setInterval(() => setRequest({ refresh: false }), 60_000);
    return () => clearInterval(timer);
  }, []);
  const snapshot = useQuotaRequest(load, "加载额度失败。");
  return { ...snapshot, refresh: (refresh = true) => setRequest({ refresh }) };
}

function useClock() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function dateLabel(iso: string | null) {
  const time = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(time) ? fmtFullTime(time) : "—";
}

function countdown(target: number, now: number) {
  if (target <= now) return "重置时间已到";
  const minutes = Math.ceil((target - now) / 60_000);
  const hours = Math.floor(minutes / 60);
  if (hours >= 48) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时后重置`;
  if (hours > 0) return `${hours} 小时 ${minutes % 60} 分钟后重置`;
  return `${minutes} 分钟后重置`;
}

function LoadError({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive">
      <span>{message}</span>
      {retry && <button type="button" className={BUTTON} onClick={retry}>重试</button>}
    </div>
  );
}

function RefreshButton({ loading, onClick }: { loading: boolean; onClick: () => void }) {
  return (
    <button type="button" className={BUTTON} disabled={loading} onClick={onClick}>
      <IconRefresh size={13} className={loading ? "animate-spin" : ""} />
      {loading ? "正在刷新" : "刷新额度"}
    </button>
  );
}

function WindowBar({ window, now, children }: { window: QuotaWindow; now: number; children?: ReactNode }) {
  const used = clampQuotaPercent(window.usedPercent);
  const remaining = 100 - used;
  const label = quotaWindowLabel(window.kind, window.label);
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  const barColor = remaining <= 20 ? "bg-destructive" : remaining <= 50 ? "bg-warning" : "bg-success";
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs">
        <span className="font-medium text-foreground">{label}</span>
        <span className="num text-muted-foreground">
          已用 {quotaPercent(used)} · <strong className="text-foreground">剩余 {quotaPercent(remaining)}</strong>
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-secondary" role="progressbar" aria-label={`${label}剩余额度`} aria-valuenow={remaining} aria-valuemin={0} aria-valuemax={100}>
        <div className={`h-full rounded-full ${barColor}`} style={{ width: `${remaining}%` }} />
      </div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="t-caption num" title={dateLabel(window.resetsAt)}>
          {Number.isFinite(reset) ? <time dateTime={window.resetsAt ?? undefined}>{countdown(reset, now)}</time> : "未提供重置时间"}
        </span>
        {children}
      </div>
    </div>
  );
}

const QUOTA_SOURCES: Record<string, string> = {
  wham: "Codex OAuth",
  rollout: "Codex 会话记录",
  oauth: "本地 OAuth",
  "api-key": "API 密钥",
};

function ProviderHeading({ provider }: { provider: ProviderQuota }) {
  const stale = provider.reason === "stale" && provider.available;
  const source = provider.source && (QUOTA_SOURCES[provider.source] ?? provider.source);
  return (
    <div className="min-w-0 space-y-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <ProviderMark tool={provider.tool} size={16} />
        <h3 className="break-all text-sm font-semibold">{provider.label}</h3>
        <span className={`rounded bg-secondary px-1.5 py-0.5 text-[10px] ${stale ? "text-warning" : "text-muted-foreground"}`}>
          {stale ? "缓存" : provider.available ? "可用" : "不可用"}
        </span>
      </div>
      <p className="break-all text-[11px] text-muted-foreground">
        <span className="font-mono">{provider.accountKey}</span>
        {provider.planType && ` · ${provider.planType}`}
        {source && ` · ${source}`}
        {provider.fetchedAt && <> · <time dateTime={provider.fetchedAt}>{dateLabel(provider.fetchedAt)}</time></>}
      </p>
    </div>
  );
}

function ProviderStatus({ provider, onRetry, loading }: { provider: ProviderQuota; onRetry: () => void; loading: boolean }) {
  if (provider.available && !provider.reason && provider.windows.length) return null;
  const message = provider.reason ? quotaMessage(provider.reason) : "暂无官方额度窗口。";
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-secondary/55 px-2.5 py-1.5 text-xs text-muted-foreground">
      <span>{message}</span>
      <button type="button" className="text-primary hover:underline disabled:opacity-45" onClick={onRetry} disabled={loading}>重试</button>
    </div>
  );
}

function estimateLabel(target: CapacityTarget, money: MoneyDisplay) {
  if (target.fullWindowCostCny != null) return fmtMoney(target.fullWindowCostCny, money.currency, money.fxRate);
  if (target.fullWindowTokens != null) return `${fmtTokensCompact(target.fullWindowTokens)} Token`;
  return "—";
}

export function QuotaOverview({ currency, fxRate }: QuotaProps) {
  const quota = useQuotaSnapshot();
  const now = useClock();
  const data = quota.data;
  const providers = data?.providers.filter((provider) => !isQuotaCardHidden(data.hiddenQuotaCards, provider));
  return (
    <section className={`${PANEL} space-y-3`} aria-label="额度限制" aria-busy={quota.loading}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="t-label">额度限制</h2>
          <p className="t-caption">官方剩余额度 · 等效估算仅显示达到置信度门槛的结果</p>
        </div>
        <RefreshButton loading={quota.loading} onClick={() => quota.refresh()} />
      </header>
      {quota.error && <LoadError message={quota.error} retry={() => quota.refresh()} />}
      {quota.loading && !quota.data && <p className="t-caption">正在加载额度…</p>}
      {providers?.length === 0 && <p className="t-caption">没有在首页显示的额度卡片。</p>}
      {providers && providers.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2">
          {providers.map((provider) => {
            const targets = data?.capacity[provider.accountKey]?.targets ?? [];
            return (
              <article key={provider.accountKey} className="min-w-0 space-y-3 rounded-md border border-border/60 p-3">
                <ProviderHeading provider={provider} />
                <ProviderStatus provider={provider} loading={quota.loading} onRetry={() => quota.refresh()} />
                {provider.windows.map((window, idx) => {
                  const estimate = overviewEstimate(provider.tool, window.kind, targets);
                  return (
                    <WindowBar key={`${window.kind}:${window.label ?? ""}:${idx}`} window={window} now={now}>
                      {estimate && <span className="t-caption num">全窗口等效 {estimateLabel(estimate, { currency, fxRate })} · {estimate.confidenceScore} 分</span>}
                    </WindowBar>
                  );
                })}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

const CALIBRATION_NOTICES: Record<CalibrationAction, string> = {
  start: "已记录测算起点。",
  end: "测算已结束。",
  cancel: "已取消测算。",
};

function quotaDetailWindows(snapshot: QuotaSnapshot, provider: ProviderQuota) {
  const windows = new Map(provider.windows.map((window) => [window.kind, quotaWindowLabel(window.kind, window.label)]));
  for (const target of snapshot.capacity[provider.accountKey]?.targets ?? []) {
    if (!windows.has(target.window)) windows.set(target.window, quotaWindowLabel(target.window));
  }
  for (const session of snapshot.activeCalibrations) {
    if (session.accountKey === provider.accountKey && !windows.has(session.window)) {
      windows.set(session.window, quotaWindowLabel(session.window));
    }
  }
  return Array.from(windows, ([value, label]) => ({ value, label }));
}

export function QuotaPage({ currency, fxRate, readOnly }: QuotaProps) {
  const quota = useQuotaSnapshot();
  const now = useClock();
  const settings = useQuotaRequest(fetchSettings, "加载额度设置失败。");
  const [savedApp, setSavedApp] = useState<AppSettingsRedacted | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const app = savedApp ?? settings.data?.app;
  const locked = readOnly || settings.data?.readOnly === true || pending;
  const data = quota.data;
  const hidden = savedApp?.hiddenQuotaCards ?? data?.hiddenQuotaCards ?? [];
  const expandedProvider = data?.providers.find((provider) => provider.accountKey === expanded);

  async function mutate(operation: () => Promise<void>, success: string, fallback: string) {
    if (locked || pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setFailure(null);
    setNotice(null);
    try {
      await operation();
      setNotice(success);
      return true;
    } catch (error) {
      setFailure(quotaError(error, fallback));
      return false;
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  const save: SaveSettings = (patch, refresh = true) => mutate(async () => {
    const result = await saveAppSettings(patch);
    setSavedApp(result.app);
    if (refresh) quota.refresh();
  }, "已保存额度设置。", "保存额度设置失败。");

  function toggleVisibility(provider: ProviderQuota, visible: boolean) {
    if (!data) return;
    void save({ hiddenQuotaCards: setQuotaCardVisible(hidden, provider, data.providers, visible) }, false);
  }

  function runCalibration(action: CalibrationAction, provider: ProviderQuota, window: string) {
    void mutate(async () => {
      await calibrateQuota(action, { provider: provider.provider, accountKey: provider.accountKey, window });
      quota.refresh(false);
    }, CALIBRATION_NOTICES[action], "提交测算失败。");
  }

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-2.5">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">额度</h1>
          <p className="t-caption">查看各账号的官方额度、采样和测算结果。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          {data && <time className="t-caption num" dateTime={data.fetchedAt}>更新于 {dateLabel(data.fetchedAt)}</time>}
          <RefreshButton loading={quota.loading} onClick={() => quota.refresh()} />
        </div>
      </header>
      {quota.error && <LoadError message={quota.error} retry={() => quota.refresh()} />}
      {data?.sampleError && (
        <div role="alert" className="rounded-lg border border-warning/40 bg-warning/10 px-4 py-2.5 text-xs text-warning">
          后台额度采样写入异常：{data.sampleError}（展示为最近缓存快照，请检查数据目录权限或磁盘空间）
        </div>
      )}
      {failure && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/35 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <span>{failure}</span>
          <button
            type="button"
            aria-label="关闭错误提示"
            onClick={() => setFailure(null)}
            className="rounded p-0.5 text-destructive/80 hover:bg-destructive/15 hover:text-destructive"
          >
            <IconClose size={12} />
          </button>
        </div>
      )}
      {notice && (
        <div role="status" className="flex items-center justify-between gap-2 rounded-md border border-success/35 bg-success/10 px-3 py-1.5 text-xs text-success">
          <span>{notice}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setNotice(null)}
            className="rounded p-0.5 text-success/80 hover:bg-success/15 hover:text-success"
          >
            <IconClose size={12} />
          </button>
        </div>
      )}
      {quota.loading && !data && <p className="t-caption" role="status">正在加载额度…</p>}
      {data?.providers.length === 0 && <p className="t-caption">没有可显示的额度账号。</p>}
      {data && data.providers.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {data.providers.map((provider) => {
            const open = provider.accountKey === expanded;
            return (
              <article key={provider.accountKey} className={`${PANEL} flex min-w-0 flex-col gap-3`}>
                <header className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
                  <ProviderHeading provider={provider} />
                  <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                    <input type="checkbox" className="accent-primary disabled:opacity-45" checked={!isQuotaCardHidden(hidden, provider)} disabled={locked} onChange={(event) => toggleVisibility(provider, event.target.checked)} />
                    在首页显示
                  </label>
                </header>
                <ProviderStatus provider={provider} loading={quota.loading} onRetry={() => quota.refresh()} />
                {provider.windows.map((window, idx) => (
                  <WindowBar key={`${window.kind}:${window.label ?? ""}:${idx}`} window={window} now={now} />
                ))}
                {provider.creditsBalance != null && <p className="t-caption num">积分余额：{provider.creditsBalance.toLocaleString("zh-CN")}</p>}
                <div className="mt-auto">
                  <button type="button" onClick={() => setExpanded(open ? null : provider.accountKey)} aria-expanded={open} aria-controls={open ? "quota-account-details" : undefined} className={BUTTON}>
                    {open ? "收起详情" : "查看详情"}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
      {data && expandedProvider && (
        <QuotaDetails key={expandedProvider.accountKey} data={data} provider={expandedProvider} money={{ currency, fxRate }} locked={locked || quota.loading || !!quota.error} onCalibration={runCalibration} />
      )}
      <section className={`${PANEL} space-y-3`} aria-label="额度配置" aria-busy={settings.loading}>
        <header>
          <h2 className="t-label">额度配置</h2>
          <p className="t-caption">API 密钥仅用于查询额度，已保存的密钥不会显示。</p>
        </header>
        {settings.error && <LoadError message={settings.error} retry={settings.retry} />}
        {settings.loading && !app && <p className="t-caption">正在加载设置…</p>}
        {!settings.loading && !settings.error && !app && <p className="t-caption">当前服务未提供额度配置。</p>}
        {app && <QuotaConfiguration app={app} disabled={locked} save={save} />}
      </section>
    </div>
  );
}

function QuotaDetails({ data, provider, money, locked, onCalibration }: {
  data: QuotaSnapshot;
  provider: ProviderQuota;
  money: MoneyDisplay;
  locked: boolean;
  onCalibration: (action: CalibrationAction, provider: ProviderQuota, window: string) => void;
}) {
  const [selection, setSelection] = useState<string | null>(null);
  const windows = quotaDetailWindows(data, provider);
  const selected = windows.find((item) => item.value === selection) ?? windows[0];
  const capacity = data.capacity[provider.accountKey]?.targets;
  const active = data.activeCalibrations.find((session) => session.provider === provider.provider && session.accountKey === provider.accountKey && session.window === selected?.value);
  const current = provider.available && provider.reason !== "stale" && provider.windows.some((window) => window.kind === selected?.value);
  return (
    <section id="quota-account-details" className={`${PANEL} space-y-4`} aria-label={`${provider.label}额度详情`}>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="t-label">{provider.label} · 额度详情</h2>
          <p className="t-caption break-all font-mono">{provider.accountKey}</p>
        </div>
        {selected && windows.length > 1 && <NativeSelect ariaLabel="额度窗口" value={selected.value} onChange={setSelection} options={windows} />}
      </header>
      {!selected && <p className="t-caption">没有可查看的额度窗口。</p>}
      {selected && (
        <Fragment key={selected.value}>
          <QuotaWindowRecords provider={provider.provider} accountKey={provider.accountKey} window={selected.value} revision={data.fetchedAt} />
          <CapacityTable window={selected.label} targets={capacity?.filter((item) => item.window === selected.value)} money={money} />
          {(capacity || active) && <section className="space-y-2 border-t border-border/60 pt-3" aria-label="手动测算">
            <h3 className="t-label">手动测算</h3>
            <div className="flex flex-wrap items-center gap-2">
              {active ? (
                <>
                  <button type="button" className={BUTTON} disabled={locked || !current} onClick={() => onCalibration("end", provider, selected.value)}>结束并测算</button>
                  <button type="button" className={BUTTON} disabled={locked} onClick={() => onCalibration("cancel", provider, selected.value)}>取消测算</button>
                  <p className="t-caption num">起点：{dateLabel(active.startedAt)} · 已用 {quotaPercent(active.startUsedPercent)}</p>
                </>
              ) : (
                <button type="button" className={BUTTON} disabled={locked || !current} onClick={() => onCalibration("start", provider, selected.value)}>设为测算起点</button>
              )}
              {!current && <p className="t-caption">开始或结束测算需要可用的最新官方额度。</p>}
            </div>
          </section>}
          <CalibrationHistory provider={provider.provider} accountKey={provider.accountKey} window={selected.value} revision={data.fetchedAt} />
        </Fragment>
      )}
    </section>
  );
}

const TREND_RANGES = [{ value: "24", label: "24 小时" }, { value: "168", label: "7 天" }] as const;

type DetailRequest = { provider: string; accountKey: string; window: string; revision: string };

function QuotaWindowRecords({ provider, accountKey, window, revision }: DetailRequest) {
  const [range, setRange] = useState<(typeof TREND_RANGES)[number]["value"]>("24");
  return (
    <section className="space-y-2" aria-label="额度趋势及采样">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="t-label">额度趋势</h3>
        <SegmentedTabs value={range} onChange={setRange} options={TREND_RANGES} />
      </div>
      <QuotaSamples key={range} provider={provider} accountKey={accountKey} window={window} revision={revision} hours={range === "24" ? 24 : 168} />
    </section>
  );
}

function QuotaSamples({ provider, accountKey, window, revision, hours }: DetailRequest & { hours: QuotaHours }) {
  const [limit, setLimit] = useState(RECORD_PAGE);
  const load = useCallback(async (signal: AbortSignal) => {
    const samples = await fetchQuotaSamples({ provider, accountKey, window }, hours, signal);
    samples.sort((a, b) => Date.parse(a.sampledAt) - Date.parse(b.sampledAt));
    return { samples, fetchedAt: Date.now() };
  }, [provider, accountKey, window, hours]);
  const { data, error, loading, retry } = useQuotaRequest(load, "加载额度采样失败。", revision);
  return (
    <div className="space-y-2" aria-busy={loading}>
      {error && <LoadError message={error} retry={retry} />}
      {loading && !data && <p className="t-caption">正在加载采样…</p>}
      {data && <QuotaTrend samples={data.samples} hours={hours} now={data.fetchedAt} />}
      {data && data.samples.length > 0 && (
        <details className="rounded-md border border-border/60 px-3 py-2">
          <summary className="cursor-pointer text-xs font-medium">采样记录（{data.samples.length} 条）</summary>
          <ul className="mt-2 divide-y divide-border/50">
            {data.samples.slice(-limit).reverse().map((sample, index) => (
              <li key={`${sample.sampledAt}:${index}`} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-1.5 text-xs text-muted-foreground">
                <time dateTime={sample.sampledAt}>{dateLabel(sample.sampledAt)}</time>
                <span className="num">已用 {quotaPercent(sample.usedPercent)} · {sample.source === "manual-calibration" ? "手动测算" : "自动采样"} · 重置 {dateLabel(sample.resetsAt)}</span>
              </li>
            ))}
          </ul>
          {limit < data.samples.length && <button type="button" className={BUTTON} onClick={() => setLimit(limit + RECORD_PAGE)}>显示更多采样</button>}
        </details>
      )}
    </div>
  );
}

const PLOT_WIDTH = 640;
const PLOT_HEIGHT = 96;
const PLOT_GAP_MS = 5 * 60_000;

function buildQuotaTrend(samples: readonly QuotaSample[], start: number, end: number) {
  let path = "";
  let previous: { time: number; used: number; reset: number; x: number } | undefined;
  for (const sample of samples) {
    const time = Date.parse(sample.sampledAt);
    if (!Number.isFinite(time) || time < start || time > end) continue;
    const used = clampQuotaPercent(sample.usedPercent);
    const reset = sample.resetsAt ? Date.parse(sample.resetsAt) : NaN;
    const x = Math.round(((time - start) / (end - start)) * PLOT_WIDTH);
    const y = Math.round((used / 100) * PLOT_HEIGHT);
    if (!previous || time - previous.time > PLOT_GAP_MS || (used < previous.used && previous.reset > previous.time && previous.reset <= time)) {
      path += `M${x},${y}h0.01`;
    } else if (used !== previous.used) {
      path += `H${x}V${y}`;
    } else if (x !== previous.x) {
      path += `H${x}`;
    }
    previous = { time, used, reset, x };
  }
  return path;
}

function QuotaTrend({ samples, hours, now }: { samples: QuotaSample[]; hours: QuotaHours; now: number }) {
  const start = now - hours * 3_600_000;
  const path = useMemo(() => buildQuotaTrend(samples, start, now), [samples, start, now]);
  const points = useMemo(() => {
    const out: { time: number; remaining: number; x: number; y: number }[] = [];
    for (const sample of samples) {
      const time = Date.parse(sample.sampledAt);
      if (!Number.isFinite(time) || time < start || time > now) continue;
      const used = clampQuotaPercent(sample.usedPercent);
      const x = ((time - start) / (now - start)) * PLOT_WIDTH;
      const y = (used / 100) * PLOT_HEIGHT;
      out.push({ time, remaining: 100 - used, x, y });
    }
    return out;
  }, [samples, start, now]);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  if (!path) return <p className="t-caption">所选时段内没有采样。</p>;
  const hovered = hoverIdx != null ? points[hoverIdx] ?? null : null;
  const handleMove = (event: React.MouseEvent<SVGSVGElement>) => {
    if (points.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const targetX = ratio * PLOT_WIDTH;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < points.length; i++) {
      const dist = Math.abs(points[i]!.x - targetX);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    setHoverIdx(best);
  };
  return (
    <figure className="space-y-2 rounded-md border border-border/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <figcaption className="t-caption">官方额度剩余比例</figcaption>
        {hovered ? (
          <span className="rounded bg-secondary/80 px-2 py-0.5 text-[11px] text-foreground num">
            {fmtShortTime(hovered.time)} · 剩余 <strong>{quotaPercent(hovered.remaining)}</strong>
          </span>
        ) : null}
      </div>
      <div className="flex items-stretch gap-2">
        <div aria-hidden className="flex h-24 flex-col justify-between text-right text-[10px] leading-none text-muted-foreground"><span>100%</span><span>50%</span><span>0%</span></div>
        <svg
          role="img"
          aria-label={`过去 ${hours} 小时官方额度剩余比例`}
          viewBox={`-1 -1 ${PLOT_WIDTH + 2} ${PLOT_HEIGHT + 2}`}
          preserveAspectRatio="none"
          onMouseMove={handleMove}
          onMouseLeave={() => setHoverIdx(null)}
          className="h-24 min-w-0 flex-1 cursor-crosshair overflow-visible text-primary"
        >
          {[0, PLOT_HEIGHT / 2, PLOT_HEIGHT].map((y) => <path key={y} d={`M0,${y}H${PLOT_WIDTH}`} className="stroke-border" vectorEffect="non-scaling-stroke" />)}
          <path d={path} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          {hovered ? (
            <line
              x1={hovered.x}
              x2={hovered.x}
              y1={0}
              y2={PLOT_HEIGHT}
              stroke="currentColor"
              strokeOpacity={0.45}
              strokeDasharray="3 3"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </svg>
      </div>
      <div className="flex justify-between pl-8 text-[10px] text-muted-foreground num">
        <span>{fmtShortTime(start)}</span><span>{fmtShortTime(now)}</span>
      </div>
    </figure>
  );
}

function CapacityTable({ window, targets, money }: { window: string; targets?: CapacityTarget[]; money: MoneyDisplay }) {
  const formatMoney = (value: number) => fmtMoney(value, money.currency, money.fxRate);
  return (
    <section className="space-y-2 border-t border-border/60 pt-3" aria-label="等效额度测算">
      <div>
        <h3 className="t-label">等效额度测算 · {window}</h3>
        <p className="t-caption">{targets ? "按四档缓存命中率推算完整窗口的等效用量，不代表官方固定额度或真实账单。" : "此账号没有可归属的本机用量，不提供等效容量。"}</p>
      </div>
      <div className="overflow-x-auto rounded-md border border-border/60">
        <table className="w-full text-xs num">
          <thead className="bg-secondary/60 text-muted-foreground">
            <tr><th scope="col" className={CELL}>缓存命中</th><th scope="col" className={CELL}>等效金额</th><th scope="col" className={CELL}>等效 Token</th><th scope="col" className={CELL}>置信度</th><th scope="col" className={CELL}>有效区间</th></tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {CACHE_TARGETS.map((rate) => {
              const target = targets?.find((item) => item.cacheHitRate === rate);
              return (
                <tr key={rate}>
                  <th scope="row" className={`${CELL} font-medium`}>{quotaPercent(rate * 100)}</th>
                  <td className={CELL}><EstimateValue value={target?.fullWindowCostCny} low={target?.lowCostCny} high={target?.highCostCny} format={formatMoney} /></td>
                  <td className={CELL}><EstimateValue value={target?.fullWindowTokens} low={target?.low} high={target?.high} format={fmtTokensCompact} /></td>
                  <td className={CELL}>{target ? `${target.confidenceScore} 分${target.sampleCount === 0 ? " · 样本不足" : ""}` : "—"}</td>
                  <td className={CELL}>{target?.sampleCount ?? "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function EstimateValue({ value, low, high, format }: {
  value?: number | null;
  low?: number | null;
  high?: number | null;
  format: (value: number) => string;
}) {
  if (value == null) return <span className="text-muted-foreground">—</span>;
  return <>{format(value)}{low != null && high != null && <span className="ml-1.5 text-muted-foreground">({format(low)}–{format(high)})</span>}</>;
}

function CalibrationHistory({ provider, accountKey, window, revision }: DetailRequest) {
  const [limit, setLimit] = useState(RECORD_PAGE);
  const load = useCallback(
    (signal: AbortSignal) => fetchQuotaHistory({ provider, accountKey, window }, signal),
    [provider, accountKey, window],
  );
  const { data, error, loading, retry } = useQuotaRequest(load, "加载测算历史失败。", revision);
  return (
    <section className="space-y-2 border-t border-border/60 pt-3" aria-label="测算历史" aria-busy={loading}>
      <h3 className="t-label">测算历史</h3>
      {error && <LoadError message={error} retry={retry} />}
      {loading && !data && <p className="t-caption">正在加载测算历史…</p>}
      {data?.length === 0 && <p className="t-caption">此窗口暂无测算记录。</p>}
      {data && data.length > 0 && (
        <ul className="divide-y divide-border/50 rounded-md border border-border/60 px-3">
          {data.slice(0, limit).map((item) => (
            <li key={item.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 text-xs text-muted-foreground">
              <span className="num">{item.source === "auto" ? "自动采样" : "手动测算"} · {dateLabel(item.startedAt)} → {dateLabel(item.endedAt)}</span>
              <span className="num">已用 {quotaPercent(item.startUsedPercent)} → {quotaPercent(item.endUsedPercent)} · 消耗 {quotaPercent(item.deltaPercent)}</span>
            </li>
          ))}
        </ul>
      )}
      {data && limit < data.length && <button type="button" className={BUTTON} onClick={() => setLimit(limit + RECORD_PAGE)}>显示更多历史</button>}
    </section>
  );
}

function QuotaConfiguration({ app, disabled, save }: { app: AppSettingsRedacted; disabled: boolean; save: SaveSettings }) {
  const [defaultKey, setDefaultKey] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const named = app.kimiQuotaAccounts.find((account) => account.accountKey === editing);

  async function saveDefault(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const kimiApiKey = defaultKey.trim();
    if (kimiApiKey && await save({ kimiApiKey })) setDefaultKey("");
  }

  async function clearDefault() {
    if (await save({ clearKimiApiKey: true })) setDefaultKey("");
  }

  async function removeAccount(accountKey: string) {
    if (await save({ removeKimiQuotaAccount: accountKey }) && editing === accountKey) setEditing(null);
  }

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <label className="inline-flex items-center gap-2 text-xs font-medium">
          <input type="checkbox" checked={app.codexQuotaOauth} disabled={disabled} onChange={(event) => void save({ codexQuotaOauth: event.target.checked })} className="accent-primary disabled:opacity-45" />
          允许使用 Codex OAuth 查询官方额度
        </label>
        <p className="t-caption">未开启时仅从本地 Codex 会话记录读取。</p>
      </div>
      <form className="space-y-2 border-t border-border/60 pt-3" onSubmit={saveDefault}>
        <div>
          <h3 className="t-label">Kimi 默认账号</h3>
          <p className="t-caption">{app.hasKimiApiKey ? "已设置 API 密钥。" : "未设置 API 密钥，将尝试使用本地 OAuth。"}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <input aria-label="Kimi 默认账号 API 密钥" type="password" autoComplete="new-password" placeholder="输入新的 API 密钥" value={defaultKey} onChange={(event) => setDefaultKey(event.target.value)} className={`${INPUT} w-60`} disabled={disabled} />
          <button type="submit" className={BUTTON} disabled={disabled || !defaultKey.trim()}>保存密钥</button>
          {app.hasKimiApiKey && <button type="button" className={BUTTON} disabled={disabled} onClick={() => void clearDefault()}>清除密钥</button>}
        </div>
      </form>
      <section className="space-y-2 border-t border-border/60 pt-3" aria-label="Kimi 命名账号">
        <div>
          <h3 className="t-label">Kimi 命名账号</h3>
          <p className="t-caption">为其他 Kimi API 密钥配置独立的额度卡片和采样历史。</p>
        </div>
        {app.kimiQuotaAccounts.length > 0 && (
          <ul className="divide-y divide-border/50 rounded-md border border-border/60 px-3">
            {app.kimiQuotaAccounts.map((account) => (
              <li key={account.accountKey} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
                <span className="break-all"><strong>{account.label}</strong> <span className="font-mono text-muted-foreground">{account.accountKey} · {account.hasApiKey ? "已设置密钥" : "未设置密钥"}</span></span>
                <span className="flex gap-2">
                  <button type="button" className={BUTTON} disabled={disabled} onClick={() => setEditing(account.accountKey)}>编辑</button>
                  <button type="button" className={BUTTON} disabled={disabled} onClick={() => void removeAccount(account.accountKey)}>移除</button>
                </span>
              </li>
            ))}
          </ul>
        )}
        <NamedAccountForm key={named ? `edit:${named.accountKey}` : "create"} account={named} existing={app.kimiQuotaAccounts} disabled={disabled} save={save} onCancel={() => setEditing(null)} />
      </section>
    </div>
  );
}

type NamedAccount = AppSettingsRedacted["kimiQuotaAccounts"][number];

function NamedAccountForm({ account, existing, disabled, save, onCancel }: {
  account?: NamedAccount;
  existing: readonly NamedAccount[];
  disabled: boolean;
  save: SaveSettings;
  onCancel: () => void;
}) {
  const [accountKey, setAccountKey] = useState(account?.accountKey ?? "");
  const [label, setLabel] = useState(account?.label ?? "");
  const [apiKey, setApiKey] = useState("");
  const key = accountKey.trim();
  const conflict = !account && (key === "default" || existing.some((item) => item.accountKey === key));
  const valid = /^[a-z0-9._-]{1,64}$/.test(key) && !conflict;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid || (!account && !apiKey.trim())) return;
    const apiKeyValue = apiKey.trim();
    if (await save({ kimiQuotaAccount: { accountKey: key, label: label.trim(), ...(apiKeyValue ? { apiKey: apiKeyValue } : {}) } })) {
      onCancel();
      setAccountKey("");
      setLabel("");
      setApiKey("");
    }
  }

  return (
    <form className="space-y-2" onSubmit={submit}>
      <div className="flex flex-wrap items-center gap-2">
        <input aria-label="Kimi 账号标识" placeholder="账号标识（如 work）" value={accountKey} onChange={(event) => setAccountKey(event.target.value)} maxLength={64} className={`${INPUT} w-40`} disabled={disabled || !!account} autoComplete="off" />
        <input aria-label="Kimi 账号名称" placeholder="显示名称（可选）" value={label} onChange={(event) => setLabel(event.target.value)} className={`${INPUT} w-40`} disabled={disabled} />
        <input aria-label="Kimi 命名账号 API 密钥" placeholder={account ? "留空保留当前密钥" : "API 密钥"} type="password" autoComplete="new-password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} className={`${INPUT} w-52`} disabled={disabled} />
        <button type="submit" className={BUTTON} disabled={disabled || !valid || (!account && !apiKey.trim())}>{account ? "保存账号" : "添加账号"}</button>
        {account && <button type="button" className={BUTTON} disabled={disabled} onClick={onCancel}>取消编辑</button>}
      </div>
      {!account && <p className="t-caption">{conflict ? "此标识已被使用或保留。" : "标识可用小写字母、数字、点、下划线或连字符，不超过 64 个字符。"}</p>}
    </form>
  );
}
