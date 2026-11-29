import React, { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Gauge, Play, RefreshCw, Square, X } from "lucide-react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { fetchQuota, fetchQuotaAccounts, fetchQuotaCapacityHistory, fetchQuotaSampleHistory, fetchSettings, runQuotaCalibration, saveSettings } from "@/lib/backend";
import { getCachedAccounts, getCachedQuota, setCachedAccounts, setCachedQuota } from "@/lib/quota-cache";
import { fill } from "@/i18n";
import { fmtTokens } from "@/format";
import { cn } from "@/lib/utils";
import { QuotaWindowBar } from "@/components/quota/QuotaWindowBar";
import { formatCny, reasonText, sortWindows } from "@/lib/quota-shared";

const CALIBRATION_ERROR_KEY = {
  calibration_exists: "calibrationErrorExists",
  calibration_not_found: "calibrationErrorNotFound",
  calibration_too_short: "calibrationErrorTooShort",
  calibration_too_few_tokens: "calibrationErrorTooFewTokens",
  calibration_no_quota_change: "calibrationErrorNoQuotaChange",
  calibration_coverage_pending: "calibrationErrorCoverage",
  calibration_reset: "calibrationErrorReset",
  quota_window_unavailable: "calibrationErrorWindow",
  quota_unavailable: "calibrationErrorWindow",
};

const TOOL_I18N = {
  "kimi-code": { title: "quotaTitle", hint: "quotaHint" },
  codex: { title: "codexQuotaTitle", hint: "codexQuotaHint" },
  antigravity: { title: "antigravityQuotaTitle", hint: "antigravityQuotaHint" },
};

function formatDate(value, locale) {
  const time = Date.parse(value || "");
  if (!Number.isFinite(time)) return "—";
  return new Date(time).toLocaleString(locale === "zh" ? "zh-CN" : "en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function formatRange(startIso, endIso, locale) {
  const start = Date.parse(startIso || "");
  const end = Date.parse(endIso || "");
  if (!Number.isFinite(start) || !Number.isFinite(end)) return `${formatDate(startIso, locale)} → ${formatDate(endIso, locale)}`;
  const tag = locale === "zh" ? "zh-CN" : "en-US";
  const dayTime = new Date(start).toLocaleString(tag, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  if (new Date(start).toDateString() === new Date(end).toDateString()) {
    return `${dayTime} → ${new Date(end).toLocaleTimeString(tag, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}`;
  }
  return `${dayTime} → ${new Date(end).toLocaleString(tag, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}`;
}

function methodKey(method) {
  return `capacityMethod${method.charAt(0).toUpperCase()}${method.slice(1)}`;
}

function historyBatches(history) {
  const batches = new Map();
  for (const item of history) {
    const key = `${item.createdAt}-${item.trigger || "scheduled"}-${item.calibrationId || ""}`;
    if (!batches.has(key)) batches.set(key, { ...item, targets: [] });
    batches.get(key).targets.push(item);
  }
  return [...batches.values()];
}

function observationSummary(targets, calculationStartAt, calculationEndAt) {
  const range = targets[0]?.dataRange || {};
  const start = Date.parse(calculationStartAt || range.start || "");
  const end = Date.parse(calculationEndAt || range.end || "");
  const observations = (targets[0]?.observations || []).filter((observation) => {
    const observedStart = Date.parse(observation.start || "");
    const observedEnd = Date.parse(observation.end || "");
    return (!Number.isFinite(start) || observedStart >= start) && (!Number.isFinite(end) || observedEnd <= end);
  });
  const models = new Map();
  let totalTokens = 0;
  let costCny = 0;
  let percentSpan = 0;
  let inputTotal = 0;
  let cacheReadTotal = 0;
  for (const observation of observations) {
    totalTokens += observation.totalTokens || 0;
    costCny += observation.costCny || 0;
    percentSpan += observation.dp || 0;
    for (const [name, usage] of Object.entries(observation.models || {})) {
      if (!models.has(name)) models.set(name, { totalTokens: 0, input: 0, cacheRead: 0 });
      const model = models.get(name);
      model.totalTokens += usage.totalTokens || 0;
      const input = (usage.inputOther || 0) + (usage.inputCacheRead || 0) + (usage.inputCacheCreation || 0);
      model.input += input;
      model.cacheRead += usage.inputCacheRead || 0;
      inputTotal += input;
      cacheReadTotal += usage.inputCacheRead || 0;
    }
  }
  const cacheHit = inputTotal > 0 ? cacheReadTotal / inputTotal : null;
  return { totalTokens, costCny, percentSpan, cacheHit, models: [...models.entries()], hasObservations: observations.length > 0 };
}

function HistoryList({ window, estimateKind = "standard", capacity, locale, t }) {
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const requestSeq = useRef(0);
  const query = {
    tool: capacity.tool,
    accountKey: capacity.accountKey,
    scope: capacity.usageScope,
    deviceScope: capacity.deviceScope || "all",
    window,
    estimateKind,
  };
  const queryKey = JSON.stringify(query);

  useEffect(() => {
    requestSeq.current += 1;
    setHistory(null);
    setTotal(0);
    setLoading(false);
    setFailed(false);
    setOpen(false);
  }, [queryKey]);

  const load = async (offset = 0) => {
    if (loading) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    setFailed(false);
    try {
      const data = await fetchQuotaCapacityHistory({ ...query, limit: 40, offset });
      if (seq !== requestSeq.current) return;
      const rows = data.history || [];
      setHistory((current) => offset === 0 || !current ? rows : [...current, ...rows]);
      setTotal(Number(data.total) || rows.length);
    } catch {
      if (seq !== requestSeq.current) return;
      setFailed(true);
      if (offset === 0) setHistory([]);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  };

  return (
    <div className="mt-2 border-t border-border/50 pt-2">
      <Button variant="outline" size="sm" className="h-8 gap-1.5 px-3 text-xs" aria-expanded={open} onClick={() => {
        const next = !open;
        setOpen(next);
        if (next && history === null) load(0);
      }}>
        {open ? <ChevronDown className="h-3.5 w-3.5" aria-hidden /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden />}
        {t("capacityHistory")}
      </Button>
      {open && <div className="mt-2 space-y-2.5">
        {loading && history === null && <div>{t("loading")}</div>}
        {failed && <div className="flex items-center gap-2 text-destructive"><span>{t("capacityHistoryFailed")}</span><Button variant="ghost" size="sm" className="h-6 px-2 text-[11px]" onClick={() => load(0)}>{t("retry")}</Button></div>}
        {history && !history.length && !loading && <div>{t("capacityNoHistory")}</div>}
        {history && historyBatches(history).map((batch) => {
          const observed = observationSummary(batch.targets, batch.calculationStartAt, batch.calculationEndAt);
          const trigger = batch.trigger === "manual" ? t("calibrationManual") : batch.trigger === "manual-end" ? t("calibrationManualEnd") : batch.trigger === "reanchor" ? t("calibrationReanchor") : t("calibrationScheduled");
          const dominant = observed.models.reduce((best, entry) => (entry[1].totalTokens > (best?.[1].totalTokens || 0) ? entry : best), null);
          return (
            <article key={`${batch.createdAt}-${batch.trigger}-${batch.calibrationId}`} className="space-y-1.5 border-b border-border/40 pb-2.5 last:border-0">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <span className="num t-body font-medium">
                  {formatCny(batch.targets.find((target) => Number.isFinite(target.fullWindowCostCny))?.fullWindowCostCny, locale)}
                  {dominant && <span className="ml-2 t-caption" title={dominant[0]}>{dominant[0]}</span>}
                </span>
                <span className="t-caption">{trigger} · {fill(t("capacityScore"), { score: batch.targets[0]?.confidenceScore ?? 0 })}</span>
              </div>
              <div className="t-caption">
                {t("capacityInterval")}: {formatRange(batch.calculationStartAt || batch.dataRange?.start, batch.calculationEndAt || batch.dataRange?.end, locale)}
              </div>
              {observed.hasObservations ? (
                <>
                  <div className="num t-body">
                    {t("capacityObservedUsage")}: {fmtTokens(observed.totalTokens)} · {formatCny(observed.costCny, locale)} · +{observed.percentSpan}%
                    {Number.isFinite(observed.cacheHit) && <span><span className="mx-1.5">·</span>{t("capacityCache")} {Math.round(observed.cacheHit * 1000) / 10}%</span>}
                  </div>
                  {observed.models.length > 0 && <div className="t-caption">
                    <div>{t("capacityModelBreakdown")}:</div>
                    <div className="mt-1 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
                      {observed.models.map(([name, model]) => (
                        <span key={name} className="num whitespace-nowrap">
                          <span className="text-foreground/80" title={name}>{name}</span> {fmtTokens(model.totalTokens)} · {model.input > 0 ? Math.round(model.cacheRead / model.input * 1000) / 10 : 0}%
                        </span>
                      ))}
                    </div>
                  </div>}
                </>
              ) : <div className="t-caption">{t("capacityNoObservations")}</div>}
            </article>
          );
        })}
        {history && history.length < total && (
          <Button variant="ghost" size="sm" className="h-7 px-2 text-[11px]" disabled={loading} onClick={() => load(history.length)}>
            {loading ? t("loading") : fill(t("capacityLoadMore"), { remaining: total - history.length })}
          </Button>
        )}
      </div>}
    </div>
  );
}

function estimateModelLabel(target) {
  const entries = Object.entries(target?.modelMix || {}).sort((a, b) => b[1].mix - a[1].mix);
  if (!entries.length) return null;
  const shown = entries.filter(([, shape]) => shape.mix >= 0.05).slice(0, 2);
  const list = shown.length ? shown : entries.slice(0, 1);
  if (list.length === 1) return list[0][0];
  const total = list.reduce((sum, [, shape]) => sum + shape.mix, 0);
  return list.map(([name, shape]) => `${name} ${Math.round((shape.mix / total) * 100)}%`).join(" + ");
}

function CalibrationControls({ window, capacity, locale, t, onChanged }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const active = (capacity.calibrations || []).find((item) => item.window === window);

  const run = async (action) => {
    setBusy(true);
    setMessage(null);
    try {
      await runQuotaCalibration({
        action,
        tool: capacity.tool,
        accountKey: capacity.accountKey,
        scope: capacity.usageScope,
        deviceScope: capacity.deviceScope || "all",
        window,
      });
      setMessage({ kind: "success", text: t(action === "start" ? "calibrationStarted" : action === "end" ? "calibrationFinished" : "calibrationCancelled") });
      await onChanged();
    } catch (error) {
      const key = CALIBRATION_ERROR_KEY[error.data?.error];
      setMessage({ kind: "error", text: key ? t(key) : error.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 border-t border-border/50 pt-3 text-[11px]">
      <div className="flex flex-wrap items-center gap-2">
        {active ? (
          <>
            <Button variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-[11px]" disabled={busy} onClick={() => run("end")}>
              <Square className="h-3 w-3" aria-hidden />{t("calibrationEnd")}
            </Button>
            <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-[11px] text-muted-foreground" disabled={busy} onClick={() => run("cancel")}>
              <X className="h-3 w-3" aria-hidden />{t("cancel")}
            </Button>
            <span className="text-muted-foreground">{t("calibrationActiveSince")}: {formatDate(active.startAt, locale)}</span>
          </>
        ) : (
          <>
            <Button variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-[11px]" disabled={busy} onClick={() => run("start")}>
              <Play className="h-3 w-3" aria-hidden />{t("calibrationStart")}
            </Button>
            <Button variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-[11px]" disabled={busy} onClick={() => run("end")}>
              <Square className="h-3 w-3" aria-hidden />{t("calibrationEnd")}
            </Button>
            <span className="text-muted-foreground">{t("calibrationRequirement")}</span>
          </>
        )}
      </div>
      {message && <div className={cn("mt-2", message.kind === "error" ? "text-destructive" : "text-success")} role="status">{message.text}</div>}
    </div>
  );
}

function QuotaSampleHistory({ quota, locale, t }) {
  const [open, setOpen] = useState(false);
  const [samples, setSamples] = useState(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const requestSeq = useRef(0);
  const tool = quota.tool;
  const accountKey = quota.accountKey || quota.capacity?.accountKey;
  const queryKey = `${tool}:${accountKey}`;

  useEffect(() => {
    requestSeq.current += 1;
    setSamples(null);
    setTotal(0);
    setLoading(false);
    setFailed(false);
    setOpen(false);
  }, [queryKey]);

  const load = async (offset = 0) => {
    if (loading || !tool || !accountKey) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    setFailed(false);
    try {
      const data = await fetchQuotaSampleHistory({ tool, accountKey, limit: 20, offset });
      if (seq !== requestSeq.current) return;
      const rows = data.samples || [];
      setSamples((current) => offset === 0 || !current ? rows : [...current, ...rows]);
      setTotal(Number(data.total) || rows.length);
    } catch {
      if (seq === requestSeq.current) setFailed(true);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  };

  if (!tool || !accountKey) return null;
  return (
    <div className="mt-3 border-t border-border/50 pt-2">
      <Button variant="outline" size="sm" className="h-8 gap-1.5 px-3 text-xs" aria-expanded={open} onClick={() => {
        const next = !open;
        setOpen(next);
        if (next && samples === null) load(0);
      }}>
        {open ? <ChevronDown className="h-3.5 w-3.5" aria-hidden /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden />}
        {t("quotaSamplesTitle")}
      </Button>
      {open && <div className="mt-2 space-y-2">
        <div>{t("quotaSamplesHint")}</div>
        {loading && samples === null && <div>{t("loading")}</div>}
        {failed && <div className="text-destructive">{t("capacityHistoryFailed")}</div>}
        {samples && !samples.length && <div>{t("capacityNoHistory")}</div>}
        {(samples || []).map((sample) => (
          <div key={`${sample.window}-${sample.sampledAt}-${sample.source}`} className="flex flex-wrap items-baseline justify-between gap-x-3 border-b border-border/40 pb-1.5 last:border-0">
            <span>{formatDate(sample.sampledAt, locale)}</span>
            <span>{sample.window === "session" ? t("quota5h") : t("quotaWeekly")} · <strong className="text-foreground/80">{sample.usedPercent}% {t("quotaUsed")}</strong> · {sample.source === "manual-calibration" ? t("calibrationManual") : t("calibrationScheduled")}</span>
          </div>
        ))}
        {samples && samples.length < total && <Button variant="ghost" size="sm" className="h-7 px-2 text-[11px]" disabled={loading} onClick={() => load(samples.length)}>{loading ? t("loading") : fill(t("capacityLoadMore"), { remaining: total - samples.length })}</Button>}
      </div>}
    </div>
  );
}

function CapacitySection({ capacity, quota, locale, t, onChanged }) {
  const [expanded, setExpanded] = useState(false);
  if (!capacity || !Array.isArray(capacity.targets)) return null;

  return (
    <section className="mt-4 space-y-3 border-t border-border/70 pt-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <h3 className="text-sm font-semibold tracking-tight text-foreground">{t("capacityTitle")}</h3>
          <p className="text-[11px] leading-relaxed text-muted-foreground">{t("capacityScopeHint")}</p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="h-7 shrink-0 gap-1 px-2.5 text-[11px]"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
        >
          {expanded ? <ChevronDown className="h-3.5 w-3.5" aria-hidden /> : <ChevronRight className="h-3.5 w-3.5" aria-hidden />}
          {expanded ? t("capacityCollapse") : t("capacityDetails")}
        </Button>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {["session", "weekly"].map((window) => {
          const windowTargets = capacity.targets.filter((target) => target.window === window);
          const preferred = windowTargets.find((target) => target.cacheHitRate === 0.95 && Number.isFinite(target.fullWindowCostCny))
            || windowTargets.find((target) => Number.isFinite(target.fullWindowCostCny));
          const best = windowTargets.reduce((current, target) => ((target.confidenceScore || 0) > (current?.confidenceScore || 0) ? target : current), null);
          const detailMaximum = preferred
            ? (capacity.maxima || []).find((item) => item.window === preferred.window && item.cacheHitRate === preferred.cacheHitRate && (item.estimateKind || "standard") === "standard")
            : null;
          return (
            <div key={window} className="rounded-md border border-border/50 bg-muted/20 px-3 py-2.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-xs text-muted-foreground">{window === "session" ? t("quota5h") : t("quotaWeekly")}</span>
                <span className="num text-xl font-semibold tabular-nums tracking-tight text-foreground">
                  {preferred ? formatCny(preferred.fullWindowCostCny, locale) : t("capacityInsufficient")}
                </span>
              </div>
              {expanded && (
                <div className="t-caption mt-2 space-y-1.5 border-t border-border/50 pt-2">
                  {preferred && <div>{Math.round((preferred.cacheHitRate || 0) * 100)}% cache{estimateModelLabel(preferred) ? ` · ${estimateModelLabel(preferred)}` : ""}</div>}
                  {best && Number.isFinite(best.confidenceScore) && (
                    <div>{t("capacityQuality")} {fill(t("capacityScore"), { score: best.confidenceScore })}</div>
                  )}
                  {preferred && (
                    <>
                      <div>
                        {t(methodKey(preferred.method))} · {fill(t("capacitySamples"), { n: preferred.sampleCount })}
                        {preferred.confidence ? (
                          <> · {t(`capacityConfidence${preferred.confidence.charAt(0).toUpperCase()}${preferred.confidence.slice(1)}`)}</>
                        ) : null}
                      </div>
                      {preferred.outlierCount > 0 && <div>{fill(t("capacityOutliers"), { n: preferred.outlierCount })}</div>}
                      {detailMaximum && Number.isFinite(detailMaximum.fullWindowCostCny) && (
                        <div>{t("capacityMax")}: {formatCny(detailMaximum.fullWindowCostCny, locale)} · {formatDate(detailMaximum.createdAt, locale)}</div>
                      )}
                      <div>{t("capacityInterval")}: {formatDate(preferred.dataRange?.start, locale)} → {formatDate(preferred.dataRange?.end, locale)}</div>
                    </>
                  )}
                  <HistoryList window={window} estimateKind="standard" capacity={capacity} locale={locale} t={t} />
                  <CalibrationControls window={window} capacity={capacity} locale={locale} t={t} onChanged={onChanged} />
                </div>
              )}
            </div>
          );
        })}
      </div>
      {expanded && <p className="t-caption mt-2">{t("capacityHint")}</p>}
      {expanded && capacity.usageScope === "kimi-code-only" && <div className="mt-2 text-[11px] text-warning">{t("capacityScopeWarning")}</div>}
      {expanded && quota?.available ? <QuotaSampleHistory quota={quota} locale={locale} t={t} /> : null}
    </section>
  );
}

export function QuotaCard({
  t,
  locale,
  refreshSignal,
  tool = "kimi-code",
  detail = false,
  accountKey = null,
  accountLabel = null,
  onSettingsChanged,
  peerDevices = [],
}) {
  const [deviceScope, setDeviceScope] = useState("all");
  const [scope, setScope] = useState("all-clients");
  const cachedLite = getCachedQuota(tool, accountKey, true);
  const cachedFull = detail ? getCachedQuota(tool, accountKey, false, deviceScope, scope) : null;
  const [quota, setQuota] = useState(() => cachedFull || cachedLite || null);
  const [loading, setLoading] = useState(() => !(cachedFull || cachedLite));
  const [error, setError] = useState(null);
  const [hiddenQuotaCards, setHiddenQuotaCards] = useState([]);
  const [homeSaving, setHomeSaving] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [hasKey, setHasKey] = useState(false);
  const [keySaving, setKeySaving] = useState(false);
  const [saveMsg, setSaveMsg] = useState(null); // { ok, text } — validation result after saving a key
  const [, forceTick] = useState(0);
  const requestSeq = useRef(0);
  const cardId = `${tool}:${accountKey || "default"}`;
  const showOnHome = !hiddenQuotaCards.includes(cardId);
  const estimationEnabled = tool === "kimi-code" || tool === "codex" || tool === "antigravity";
  const hasToolScope = tool === "kimi-code" || tool === "codex";
  const peerOptions = [...new Set((peerDevices || []).filter(Boolean))];

  useEffect(() => {
    let active = true;
    fetchSettings().then((settings) => {
      if (!active) return;
      setScope(tool === "codex"
        ? settings.quotaEstimation?.codexOnly ? "codex-only" : "all-clients"
        : tool === "kimi-code" && settings.quotaEstimation?.kimiCodeOnly
          ? "kimi-code-only"
          : "all-clients");
      setHiddenQuotaCards(settings.dashboard?.hiddenQuotaCards || []);
      if (tool === "kimi-code") {
        const account = (settings.quotaAccounts || []).find((a) => a.accountKey === (accountKey || "kimi:default"));
        setHasKey(Boolean(account ? account.hasApiKey : settings.hasKimiApiKey));
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [tool, accountKey]);

  const load = useCallback(async (refresh = false) => {
    const seq = ++requestSeq.current;
    const seed = !refresh && (
      getCachedQuota(tool, accountKey, !detail, deviceScope, scope)
      || getCachedQuota(tool, accountKey, true)
    );
    if (seed) {
      setQuota(seed);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      // 先 lite 快显官方窗口（与首页「限制」同路径），再异步补测算。
      const lite = await fetchQuota(refresh, tool, scope, accountKey, { lite: true, deviceScope });
      if (seq !== requestSeq.current) return;
      setCachedQuota(tool, accountKey, true, lite);
      setQuota((prev) => {
        if (prev?.capacity && !lite.capacity && (prev.capacity.deviceScope || "all") === deviceScope && (prev.capacity.usageScope || "all-clients") === scope) {
          return { ...lite, capacity: prev.capacity };
        }
        return lite;
      });
      setLoading(false);
      if (!detail) return;
      try {
        const full = await fetchQuota(refresh, tool, scope, accountKey, { lite: false, deviceScope });
        if (seq !== requestSeq.current) return;
        setCachedQuota(tool, accountKey, false, full, deviceScope, scope);
        setQuota(full);
      } catch {
        // 窗口已展示；测算失败不盖掉主数据。
      }
    } catch (e) {
      if (seq === requestSeq.current) {
        if (!seed) setError(e.message || t("quotaLoadFailed"));
        setLoading(false);
      }
    }
  }, [tool, scope, deviceScope, accountKey, t, detail]);

  const previousRefreshSignal = useRef(refreshSignal);
  useEffect(() => {
    const refresh = refreshSignal !== previousRefreshSignal.current;
    previousRefreshSignal.current = refreshSignal;
    load(refresh);
  }, [load, refreshSignal]);
  useEffect(() => {
    const timer = setInterval(() => forceTick((x) => x + 1), 60_000);
    return () => clearInterval(timer);
  }, []);

  const changeScope = async (next) => {
    const previous = scope;
    setScope(next);
    try {
      const saved = await saveSettings({ quotaEstimation: tool === "codex" ? { codexOnly: next === "codex-only" } : { kimiCodeOnly: next === "kimi-code-only" } });
      onSettingsChanged?.(saved);
    } catch (e) {
      setScope(previous);
      setError(e.message || t("settingsSaveFailed"));
    }
  };

  const saveApiKey = async () => {
    setKeySaving(true);
    setError(null);
    setSaveMsg(null);
    try {
      const body = tool === "kimi-code" && accountKey && accountKey !== "kimi:default"
        ? { quotaAccounts: [{ tool: "kimi-code", accountKey, apiKey }] }
        : { kimiApiKey: apiKey };
      const saved = await saveSettings(body);
      setApiKey("");
      if (tool === "kimi-code") {
        const account = (saved.quotaAccounts || []).find((a) => a.accountKey === (accountKey || "kimi:default"));
        setHasKey(Boolean(account ? account.hasApiKey : saved.hasKimiApiKey));
      }
      onSettingsChanged?.(saved);
      // Validate immediately: force a quota fetch with the new key so the
      // user knows right away whether the key actually works.
      const q = await fetchQuota(true, tool, scope, accountKey, { deviceScope });
      setCachedQuota(tool, accountKey, false, q, deviceScope, scope);
      setQuota(q);
      if (q.available) {
        setSaveMsg({ ok: true, text: t("kimiApiKeySavedOk") });
      } else {
        const reasonText = (q.reason || "").startsWith("http_") ? `HTTP ${q.reason.slice(5)}` : q.reason || "—";
        setSaveMsg({ ok: false, text: fill(t("kimiApiKeySavedBad"), { reason: reasonText }) });
      }
    } catch (e) {
      setSaveMsg({ ok: false, text: e.message || t("settingsSaveFailed") });
    } finally {
      setKeySaving(false);
    }
  };

  const changeHomeVisibility = async (visible) => {
    const previous = hiddenQuotaCards;
    const hidden = visible ? previous.filter((id) => id !== cardId) : [...new Set([...previous, cardId])];
    setHiddenQuotaCards(hidden);
    setHomeSaving(true);
    setError(null);
    try {
      const saved = await saveSettings({ dashboard: { hiddenQuotaCards: hidden } });
      setHiddenQuotaCards(saved.dashboard?.hiddenQuotaCards || []);
      onSettingsChanged?.(saved);
    } catch (e) {
      setHiddenQuotaCards(previous);
      setError(e.message || t("settingsSaveFailed"));
    } finally {
      setHomeSaving(false);
    }
  };

  const windows = quota?.windows || [];
  const unavailableReason = reasonText(quota, t);
  const i18n = TOOL_I18N[tool] || TOOL_I18N["kimi-code"];

  return (
    <Card className="border-border/80 shadow-none">
      <CardHeader className="space-y-3 pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2">
              <Gauge className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <CardTitle className="text-base font-semibold tracking-tight">
                {t(i18n.title)}
                {accountLabel && <span className="ml-2 text-xs font-normal text-muted-foreground">· {accountLabel}</span>}
              </CardTitle>
            </div>
            {detail ? <p className="text-xs leading-relaxed text-muted-foreground">{t(i18n.hint)}</p> : null}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {detail && estimationEnabled ? (
              <>
                <Select value={deviceScope} onValueChange={setDeviceScope}>
                  <SelectTrigger className="h-8 w-auto min-w-[9.5rem] max-w-[12rem] text-xs font-medium" aria-label={t("capacityDeviceScope")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t("capacityDeviceScopeAll")}</SelectItem>
                    <SelectItem value="local">{t("capacityDeviceScopeLocal")}</SelectItem>
                    {peerOptions.map((name) => (
                      <SelectItem key={name} value={`peer:${name}`}>
                        {fill(t("capacityDeviceScopePeer"), { device: name })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {hasToolScope ? (
                  <Select value={scope} onValueChange={changeScope}>
                    <SelectTrigger className="h-8 w-auto min-w-[7.5rem] max-w-[11rem] text-xs font-medium" aria-label={t("capacityScope")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all-clients">{t("capacityScopeAll")}</SelectItem>
                      {tool === "codex"
                        ? <SelectItem value="codex-only">{t("capacityScopeCodex")}</SelectItem>
                        : <SelectItem value="kimi-code-only">{t("capacityScopeKimiCode")}</SelectItem>}
                    </SelectContent>
                  </Select>
                ) : null}
              </>
            ) : null}
            <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-muted-foreground" disabled={loading} onClick={() => load(true)} aria-label={t("refresh")}>
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "icon-spin")} />
            </Button>
          </div>
        </div>
        {detail && (
          <div className="flex items-center justify-end">
            <label className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 accent-primary"
                checked={showOnHome}
                disabled={homeSaving}
                onChange={(event) => changeHomeVisibility(event.target.checked)}
              />
              {t("quotaShowOnHome")}
            </label>
          </div>
        )}
      </CardHeader>
      <CardContent className="space-y-0 pt-0">
        {error && <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive" role="alert">
          <span>{error}</span>
          <Button variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={() => load(true)}>{t("retry")}</Button>
        </div>}
        <div className="space-y-2">
          {loading && !quota ? (
            <div className="grid gap-3 sm:grid-cols-2" aria-busy="true" aria-label={t("loading")}>
              {[0, 1].map((item) => <div key={item} className="h-[88px] animate-pulse rounded-md border border-border/60 bg-secondary/30" />)}
            </div>
          ) : !quota ? (
            <div className="py-2 text-sm text-muted-foreground">{t("quotaNoUsage")}</div>
          ) : !quota.available ? (
            <div className="py-2 text-sm text-muted-foreground">{fill(t("quotaUnavailable"), { reason: unavailableReason })}</div>
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {sortWindows(windows).map((w, index) => (
                <QuotaWindowBar key={`${tool}-${index}`} window={w} t={t} variant="card" index={index} />
              ))}
            </div>
          )}
        </div>
        {detail && tool === "kimi-code" && (
          <div className="mt-4 space-y-1.5 border-t border-border/70 pt-4">
            <div className="text-xs font-medium text-foreground">{t("quotaCredentialsSection")}</div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="password"
                className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs"
                placeholder={hasKey ? t("kimiApiKeyReplace") : t("kimiApiKeyPlaceholder")}
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && apiKey.trim() && !keySaving) {
                    event.preventDefault();
                    saveApiKey();
                  }
                }}
                autoComplete="off"
              />
              <Button variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={keySaving || !apiKey.trim()} onClick={saveApiKey}>
                {t("kimiApiKeySave")}
              </Button>
              {hasKey && (
                <span className="rounded-md border border-border/70 bg-muted/30 px-2 py-0.5 text-[11px] text-muted-foreground">
                  {t("kimiApiKeyConfigured")}
                </span>
              )}
            </div>
            {saveMsg && (
              <div className={cn("text-[11px]", saveMsg.ok ? "text-foreground" : "text-destructive")} role="status">
                {saveMsg.text}
              </div>
            )}
            {!saveMsg && <div className="text-[11px] text-muted-foreground">{hasKey ? t("kimiApiKeyActive") : t("kimiApiKeyHint")}</div>}
          </div>
        )}
        {detail && quota && (
          quota.capacity
            ? <CapacitySection capacity={quota.capacity} quota={quota} locale={locale} t={t} onChanged={() => load(true)} />
            : quota.available
              ? <div className="mt-4 border-t border-border/70 pt-4 text-[11px] text-muted-foreground">{t("capacityLoading")}</div>
              : null
        )}
      </CardContent>
    </Card>
  );
}

export function QuotaToolCards(props) {
  const { tool = "kimi-code", hiddenQuotaCards = [] } = props;
  const cached = getCachedAccounts(tool);
  // 有缓存立刻渲染；无缓存先用空账号列表秒开默认卡，后台再补多账号。
  const [accounts, setAccounts] = useState(() => (cached != null ? cached : []));
  const [resolved, setResolved] = useState(() => cached != null);
  useEffect(() => {
    let active = true;
    const seed = getCachedAccounts(tool);
    if (seed != null) {
      setAccounts(seed);
      setResolved(true);
    } else {
      setAccounts([]);
      setResolved(false);
    }
    fetchQuotaAccounts(tool).then((data) => {
      if (!active) return;
      const next = data.accounts || [];
      setCachedAccounts(tool, next);
      setAccounts(next);
      setResolved(true);
    }).catch(() => {
      if (!active) return;
      setCachedAccounts(tool, []);
      setAccounts([]);
      setResolved(true);
    });
    return () => { active = false; };
  }, [tool]);
  if (!accounts.length) {
    if (!props.detail && hiddenQuotaCards.includes(`${tool}:default`)) return null;
    // 未解析完也先画默认卡（多数工具只有一个账号），避免整页 skeleton。
    return <QuotaCard {...props} accountKey={null} />;
  }
  const visibleAccounts = props.detail ? accounts : accounts.filter((account) => !hiddenQuotaCards.includes(`${tool}:${account.accountKey || "default"}`));
  if (!visibleAccounts.length) return resolved ? null : <QuotaCard {...props} accountKey={null} />;
  if (visibleAccounts.length <= 1) return <QuotaCard {...props} accountKey={visibleAccounts[0]?.accountKey || null} accountLabel={visibleAccounts[0]?.label || null} />;
  return (
    <div className="space-y-5">
      {visibleAccounts.map((account) => (
        <QuotaCard key={account.accountKey} {...props} accountKey={account.accountKey} accountLabel={account.label} />
      ))}
    </div>
  );
}
