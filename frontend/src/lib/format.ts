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

export function toolColor(toolId: string): string | undefined {
  return TOOL_COLORS[toolId];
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
