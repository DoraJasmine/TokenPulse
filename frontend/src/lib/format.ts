import type { Currency, Totals } from "../types";

export const TOOL_COLORS: Record<string, string> = {
  "kimi-code": "var(--tool-kimi-code)",
  zcode: "var(--tool-zcode)",
  codex: "var(--tool-codex)",
  "claude-code": "var(--tool-claude-code)",
  dsh: "var(--tool-dsh)",
  antigravity: "var(--tool-antigravity)",
  omp: "var(--tool-omp)",
  cursor: "var(--tool-cursor)",
  google: "var(--tool-gemini)",
  aliyun: "var(--tool-aliyun)",
};

export const CHART_FALLBACK_COLORS = [
  "var(--chart-1)",
  "var(--chart-5)",
  "var(--chart-7)",
  "var(--chart-2)",
  "var(--chart-6)",
  "var(--chart-8)",
  "var(--chart-4)",
  "var(--chart-3)",
];

export const TOKEN_TYPE_COLORS = {
  input: "var(--token-input)",
  cacheRead: "var(--token-cache-read)",
  cacheWrite: "var(--token-cache-write)",
  output: "var(--token-output)",
} as const;

export function baseToolId(toolId: string): string {
  const idx = toolId.indexOf("@kettu:");
  return idx > 0 ? toolId.slice(0, idx) : toolId;
}

export function toolColor(toolId: string): string | undefined {
  return TOOL_COLORS[toolId] ?? TOOL_COLORS[baseToolId(toolId)];
}

export function pickSeriesColor(key: string, index: number, used: Set<string>): string {
  const preferred = toolColor(key);
  if (preferred && !used.has(preferred)) {
    used.add(preferred);
    return preferred;
  }
  const fallback =
    CHART_FALLBACK_COLORS.find((color) => !used.has(color)) ?? seriesColor(key, index);
  used.add(fallback);
  return fallback;
}

export function seriesColor(key: string, index: number): string {
  return CHART_FALLBACK_COLORS[index % CHART_FALLBACK_COLORS.length]!;
}

const intFmt = new Intl.NumberFormat("zh-CN");
const dateTimeFmt = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const fullDateTimeFmt = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const axisClockFmt = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const axisDayFmt = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
});
const axisDayClockFmt = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/** Compact chart-axis / list timestamp: clock time for spans up to a day, date beyond that. */
export function fmtAxisTime(epochMs: number, spanHours: number): string {
  if (!epochMs || epochMs <= 0) return "—";
  if (spanHours <= 24) return axisClockFmt.format(epochMs);
  if (spanHours <= 7 * 24) return axisDayClockFmt.format(epochMs);
  return axisDayFmt.format(epochMs);
}

/** Minute-precision month/day timestamp for dense lists (no seconds, no year). */
export function fmtDayClock(epochMs: number): string {
  if (!epochMs || epochMs <= 0) return "—";
  return axisDayClockFmt.format(epochMs);
}

export function fmtInt(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "0";
  return intFmt.format(Math.round(n));
}

export function fmtTokensCompact(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v) || v === 0) return "0";
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `${(v / 1e3).toFixed(1)}K`;
  if (abs >= 1e3) return `${(v / 1e3).toFixed(2)}K`;
  return intFmt.format(Math.round(v));
}

export function fmtMoney(costCny: number | null | undefined, currency: Currency, fxRate: number): string {
  const raw = Number(costCny ?? 0);
  if (!Number.isFinite(raw)) return currency === "USD" ? "$0.00" : "¥0.00";
  const rate = fxRate > 0 ? fxRate : 6.67;
  const amount = currency === "USD" ? raw / rate : raw;
  const symbol = currency === "USD" ? "$" : "¥";
  const abs = Math.abs(amount);
  if (abs === 0) return `${symbol}0.00`;
  if (abs < 0.01) return `${symbol}${amount.toFixed(4)}`;
  if (abs < 100) return `${symbol}${amount.toFixed(2)}`;
  return `${symbol}${amount.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Whether every request in a row or aggregate has no catalog or custom price. */
export function isUnpriced(item: { requests?: number; unpricedRequests?: number }): boolean {
  const unpriced = Number(item.unpricedRequests ?? 0);
  if (!Number.isFinite(unpriced) || unpriced <= 0) return false;
  return unpriced >= Math.max(Number(item.requests ?? 1), 1);
}

/** Human-readable note for partial unpriced requests within an aggregate. */
export function unpricedNote(count: number): string {
  return `另有 ${fmtInt(count)} 条请求未定价，未计入费用`;
}

const CURRENCY_SYMBOLS: Record<string, string> = { CNY: "¥", USD: "$", EUR: "€", GBP: "£" };

/** An account balance in its own currency. Currencies without a symbol show their code. */
export function fmtBalance(currency: string, amount: number | null | undefined): string {
  const code = currency.trim().toUpperCase() || "CNY";
  const symbol: string | undefined = CURRENCY_SYMBOLS[code];
  const raw = Number(amount ?? 0);
  if (!Number.isFinite(raw)) return symbol ? `${symbol}0.00` : `0.00 ${code}`;
  const text = Math.abs(raw) < 100
    ? raw.toFixed(2)
    : raw.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return symbol ? `${symbol}${text}` : `${text} ${code}`;
}

export function fmtPct(ratio: number | null | undefined): string {
  const v = Number(ratio ?? 0);
  if (!Number.isFinite(v) || v <= 0) return "0%";
  const pct = v * 100;
  return pct >= 99.95 ? "100%" : `${pct.toFixed(1)}%`;
}

export function computeCacheHitRate(t: Pick<Totals, "inputOther" | "inputCacheRead" | "inputCacheCreation" | "cacheHitRate">): number {
  if (typeof t.cacheHitRate === "number" && Number.isFinite(t.cacheHitRate)) {
    return t.cacheHitRate;
  }
  const input = (t.inputOther || 0) + (t.inputCacheRead || 0) + (t.inputCacheCreation || 0);
  return input > 0 ? (t.inputCacheRead || 0) / input : 0;
}

export function fmtLatency(ms: number | null | undefined, approx?: boolean): string {
  if (ms == null || !Number.isFinite(ms) || ms <= 0) return "—";
  const prefix = approx ? "~" : "";
  if (ms >= 60_000) return `${prefix}${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1_000) return `${prefix}${(ms / 1_000).toFixed(2)}s`;
  return `${prefix}${Math.round(ms)}ms`;
}

export const MIN_SPEED_OUTPUT_TOKENS = 100;
export const MIN_SPEED_DURATION_MS = 250;
export const MAX_PLAUSIBLE_SPEED = 1_000;

export function computeRequestSpeed(record: {
  output: number;
  durationMs?: number | null;
  latencyMs?: number | null;
  firstTokenMs?: number | null;
}): number | null {
  if (!Number.isFinite(record.output) || record.output < MIN_SPEED_OUTPUT_TOKENS) {
    return null;
  }
  const hasDur = record.durationMs != null && Number.isFinite(record.durationMs) && record.durationMs > 0;
  const hasLat = record.latencyMs != null && Number.isFinite(record.latencyMs) && record.latencyMs > 0;
  const hasFt = record.firstTokenMs != null && Number.isFinite(record.firstTokenMs) && record.firstTokenMs > 0;
  const genMs = hasDur
    ? record.durationMs!
    : hasLat
      ? hasFt && record.latencyMs! > record.firstTokenMs!
        ? record.latencyMs! - record.firstTokenMs!
        : record.latencyMs!
      : null;
  if (genMs == null || genMs < MIN_SPEED_DURATION_MS) return null;
  const speed = (record.output * 1000) / genMs;
  return Number.isFinite(speed) && speed > 0 && speed <= MAX_PLAUSIBLE_SPEED ? speed : null;
}

export function computeRequestOverallSpeed(record: {
  output: number;
  latencyMs?: number | null;
}): number | null {
  if (!Number.isFinite(record.output) || record.output < MIN_SPEED_OUTPUT_TOKENS) {
    return null;
  }
  const lat = record.latencyMs;
  if (lat == null || !Number.isFinite(lat) || lat < MIN_SPEED_DURATION_MS) {
    return null;
  }
  const speed = (record.output * 1000) / lat;
  return Number.isFinite(speed) && speed > 0 && speed <= MAX_PLAUSIBLE_SPEED ? speed : null;
}

export function fmtSpeed(
  tokPerSec: number | null | undefined,
  options?: { decimals?: number; approx?: boolean },
): string {
  if (
    tokPerSec == null ||
    !Number.isFinite(tokPerSec) ||
    tokPerSec <= 0 ||
    tokPerSec > MAX_PLAUSIBLE_SPEED
  ) {
    return "—";
  }
  const prefix = options?.approx ? "~" : "";
  const decimals = options?.decimals ?? (tokPerSec >= 100 ? 0 : 1);
  return `${prefix}${tokPerSec.toFixed(decimals)} tok/s`;
}

const TRAILING_EFFORT_RE = /(?:\s*\((xhigh|max|high|medium|low|minimal|thinking)\)|[-_](xhigh|max|high|medium|low|minimal|thinking))$/i;

export interface ReasoningEffortView {
  raw: string;
  shortLabel: string;
  label: string;
  badgeClass: string;
}

export function resolveReasoningEffort(
  explicit: string | null | undefined,
  model?: string | null,
): ReasoningEffortView | null {
  let raw = (explicit ?? "").trim().toLowerCase();
  if (!raw && model) {
    const match = TRAILING_EFFORT_RE.exec(model.trim());
    if (match) raw = (match[1] ?? match[2] ?? "").toLowerCase();
  }
  if (!raw || raw === "default" || raw === "auto") return null;
  switch (raw) {
    case "xhigh":
    case "extra_high":
    case "extra-high":
      return {
        raw: "xhigh",
        shortLabel: "xhigh",
        label: "极高 (xhigh)",
        badgeClass: "bg-warning/15 text-warning border border-warning/30",
      };
    case "max":
      return {
        raw: "max",
        shortLabel: "max",
        label: "最高 (max)",
        badgeClass: "bg-warning/15 text-warning border border-warning/30",
      };
    case "high":
      return {
        raw: "high",
        shortLabel: "high",
        label: "高 (high)",
        badgeClass: "bg-primary/15 text-primary border border-primary/25",
      };
    case "medium":
    case "med":
      return {
        raw: "medium",
        shortLabel: "medium",
        label: "中 (medium)",
        badgeClass: "bg-accent text-accent-foreground border border-border/70",
      };
    case "low":
      return {
        raw: "low",
        shortLabel: "low",
        label: "低 (low)",
        badgeClass: "bg-secondary text-muted-foreground border border-border/60",
      };
    case "minimal":
    case "min":
      return {
        raw: "minimal",
        shortLabel: "minimal",
        label: "极低 (minimal)",
        badgeClass: "bg-secondary text-muted-foreground border border-border/60",
      };
    case "thinking":
    case "think":
      return {
        raw: "thinking",
        shortLabel: "thinking",
        label: "思考模式 (thinking)",
        badgeClass: "bg-primary/12 text-primary border border-primary/20",
      };
    case "none":
    case "off":
      return {
        raw: "none",
        shortLabel: "none",
        label: "关闭思考 (none)",
        badgeClass: "bg-secondary/70 text-muted-foreground border border-border/50",
      };
    default:
      return {
        raw,
        shortLabel: raw,
        label: raw,
        badgeClass: "bg-secondary text-muted-foreground border border-border/60",
      };
  }
}

export function fmtShortTime(epochMs: number): string {
  if (!epochMs || epochMs <= 0) return "—";
  return dateTimeFmt.format(epochMs);
}

export function fmtFullTime(epochMs: number): string {
  if (!epochMs || epochMs <= 0) return "—";
  return fullDateTimeFmt.format(epochMs);
}

export function fmtRelativeIso(iso: string | null | undefined): string {
  if (!iso) return "尚未扫描";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const diffSec = Math.max(0, Math.round((Date.now() - parsed) / 1000));
  if (diffSec < 5) return "刚刚";
  if (diffSec < 60) return `${diffSec} 秒前`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  return dateTimeFmt.format(parsed);
}

function escapeCsvCell(value: unknown): string {
  let str = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function downloadCsv(filename: string, headers: string[], rows: unknown[][]): void {
  const lines = [
    headers.map(escapeCsvCell).join(","),
    ...rows.map((row) => row.map(escapeCsvCell).join(",")),
  ];
  const blob = new Blob([`\uFEFF${lines.join("\r\n")}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function formatDeviceLabel(
  deviceId: string | null | undefined,
  deviceLabelMap?: ReadonlyMap<string, string>,
): string {
  const raw = (deviceId ?? "").trim();
  if (!raw || raw === "local") return "本机";
  const mapped = deviceLabelMap?.get(raw);
  if (mapped) return mapped;
  if (raw.toLowerCase().startsWith("wsl:")) {
    const distro = raw.split(":")[1]?.trim();
    return distro ? `WSL · ${distro}` : "WSL";
  }
  return raw;
}

export function formatWorkspaceDevices(
  devices: readonly string[] | null | undefined,
  deviceLabelMap?: ReadonlyMap<string, string>,
): string[] {
  if (!devices || devices.length === 0) return [];
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const dev of devices) {
    const label = formatDeviceLabel(dev, deviceLabelMap);
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels;
}

export function readCompactTableDensity(): boolean {
  try {
    return localStorage.getItem("dm_table_density") === "compact";
  } catch {
    return false;
  }
}
