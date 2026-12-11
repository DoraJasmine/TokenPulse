import { fetchJson } from "./api";

export interface QuotaWindow {
  kind: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
}

export interface ProviderQuota {
  provider: string;
  tool: string;
  label: string;
  available: boolean;
  reason: string | null;
  source: string | null;
  planType: string | null;
  creditsBalance: number | null;
  accountKey: string;
  fetchedAt: string | null;
  windows: QuotaWindow[];
}

export interface CapacityTarget {
  window: string;
  cacheHitRate: number;
  confidenceScore: number;
  sampleCount: number;
  fullWindowCostCny: number | null;
  lowCostCny: number | null;
  highCostCny: number | null;
  fullWindowTokens: number | null;
  low: number | null;
  high: number | null;
}

export interface CalibrationSession {
  id: string;
  provider: string;
  accountKey: string;
  window: string;
  startedAt: string;
  startUsedPercent: number;
}

export interface CalibrationHistoryItem {
  id: string;
  provider: string;
  accountKey: string;
  window: string;
  startedAt: string;
  source?: "auto" | "manual-calibration";
  endedAt: string;
  startUsedPercent: number;
  endUsedPercent: number;
  deltaPercent: number;
}

export interface QuotaSnapshot {
  providers: ProviderQuota[];
  capacity: Record<string, { targets: CapacityTarget[] }>;
  activeCalibrations: CalibrationSession[];
  hiddenQuotaCards: string[];
  fetchedAt: string;
  lastSampledAt?: string | null;
  sampleError?: string | null;
}

export interface QuotaConsumptionItem {
  provider: string;
  tool: string;
  label: string;
  accountKey: string;
  window: string;
  status: "available" | "reset" | "insufficient" | "no_samples";
  attributionStatus: "attributed" | "no_attribution";
  deltaPercent: number | null;
  startUsedPercent: number | null;
  endUsedPercent: number | null;
  observedStart: string | null;
  observedEnd: string | null;
  resetCount: number;
  crossedReset: boolean;
  sampleCount: number;
  sampleCoverage: "full" | "partial" | "none";
  usageTokens: number | null;
  usageCostCny: number | null;
}

export interface QuotaConsumptionResponse {
  from: number;
  to: number;
  items: QuotaConsumptionItem[];
}

export interface QuotaSample {
  sampledAt: string;
  usedPercent: number;
  resetsAt: string | null;
  source: string;
}

export type QuotaHours = 24 | 168;
export type CalibrationAction = "start" | "end" | "cancel";

type QuotaWindowIdentity = Pick<ProviderQuota, "provider" | "accountKey"> & { window: string };

export const CACHE_TARGETS = [0.85, 0.9, 0.95, 0.98] as const;

export function fetchQuota(refresh: boolean, signal: AbortSignal): Promise<QuotaSnapshot> {
  if (refresh) {
    return fetchJson("/api/quota/refresh", { method: "POST", signal });
  }
  return fetchJson("/api/quota", { signal });
}

export function fetchQuotaConsumption(
  params: {
    range?: string;
    day?: string;
    from?: number;
    to?: number;
    provider?: string;
  },
  signal?: AbortSignal,
): Promise<QuotaConsumptionResponse> {
  const sp = new URLSearchParams();
  if (params.range && params.range !== "custom") sp.set("range", params.range);
  if (params.day) sp.set("day", params.day);
  if (params.from != null) sp.set("from", String(params.from));
  if (params.to != null) sp.set("to", String(params.to));
  if (params.provider) sp.set("provider", params.provider);
  const qs = sp.toString();
  return fetchJson<QuotaConsumptionResponse>(`/api/quota/consumption${qs ? `?${qs}` : ""}`, {
    signal,
  });
}

export async function fetchQuotaSamples(
  { provider, accountKey, window }: QuotaWindowIdentity,
  hours: QuotaHours,
  signal: AbortSignal,
): Promise<QuotaSample[]> {
  const params = new URLSearchParams({ provider, accountKey, window, hours: String(hours) });
  const result = await fetchJson<{ samples: QuotaSample[] }>(`/api/quota/samples?${params}`, { signal });
  return result.samples;
}

export async function fetchQuotaHistory(
  { provider, accountKey, window }: QuotaWindowIdentity,
  signal: AbortSignal,
): Promise<CalibrationHistoryItem[]> {
  const params = new URLSearchParams({ provider, accountKey, window });
  const result = await fetchJson<{ items: CalibrationHistoryItem[] }>(`/api/quota/capacity/history?${params}`, { signal });
  return result.items;
}

export function calibrateQuota(action: CalibrationAction, identity: QuotaWindowIdentity): Promise<{
  activeCalibrations: CalibrationSession[];
  capacity: QuotaSnapshot["capacity"];
}> {
  return fetchJson("/api/quota/capacity/calibration", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...identity }),
  });
}

type QuotaCardIdentity = Pick<ProviderQuota, "tool" | "accountKey">;

function accountVisibilityKeys({ tool, accountKey }: QuotaCardIdentity): string[] {
  return accountKey.endsWith(":default")
    ? [accountKey, `${tool}:${accountKey}`, `${tool}:default`]
    : [accountKey, `${tool}:${accountKey}`];
}

export function isQuotaCardHidden(hidden: readonly string[], provider: QuotaCardIdentity): boolean {
  return hidden.includes(provider.tool) || accountVisibilityKeys(provider).some((key) => hidden.includes(key));
}

export function setQuotaCardVisible(
  hidden: readonly string[],
  provider: ProviderQuota,
  providers: readonly ProviderQuota[],
  visible: boolean,
): string[] {
  const next = new Set(hidden);
  if (visible) {
    for (const key of accountVisibilityKeys(provider)) next.delete(key);
    // Convert a tool-wide hide to per-account hides without revealing sibling cards.
    if (next.delete(provider.tool)) {
      for (const sibling of providers) {
        if (sibling.tool === provider.tool && sibling.accountKey !== provider.accountKey) {
          next.add(sibling.accountKey);
        }
      }
    }
  } else {
    next.add(provider.accountKey);
  }
  return [...next];
}

export function overviewEstimate(
  tool: string,
  window: string,
  targets: readonly CapacityTarget[],
): CapacityTarget | undefined {
  const threshold = tool === "kimi-code" ? 95 : tool === "codex" ? 80 : null;
  if (threshold === null) return undefined;
  let estimate: CapacityTarget | undefined;
  for (const candidate of targets) {
    if (candidate.window !== window || candidate.confidenceScore < threshold) continue;
    if (candidate.fullWindowCostCny === null && candidate.fullWindowTokens === null) continue;
    if (!estimate || candidate.cacheHitRate === 0.95 || (
      estimate.cacheHitRate !== 0.95 && candidate.confidenceScore > estimate.confidenceScore
    )) estimate = candidate;
  }
  return estimate;
}

export function clampQuotaPercent(percent: number): number {
  return Math.max(0, Math.min(100, percent));
}

export function quotaPercent(percent: number): string {
  return `${Number(percent.toFixed(1))}%`;
}

export function quotaWindowLabel(kind: string, label?: string): string {
  if (label === "5-hour" || (!label && kind === "session")) return "5 小时";
  if (label === "Weekly" || (!label && kind === "weekly")) return "每周";
  return label || kind;
}

const MESSAGES: Record<string, string> = {
  calibration_failed: "提交测算失败。",
  calibration_already_active: "此窗口已有正在进行的测算。",
  calibration_delta_too_low: "额度至少增加 1 个百分点后才能完成测算。起点已保留。",
  calibration_too_short: "测算至少持续 5 分钟。起点已保留。",
  calibration_usage_too_low: "此区间需至少 10,000 Token。起点已保留。",
  calibration_window_reset: "额度窗口已重置。请取消本次测算并重新开始。",
  credentials_expired: "Kimi 登录凭据已过期，请重新登录。",
  empty: "官方接口没有返回额度窗口。",
  hub_not_running: "未发现正在运行的 Antigravity 服务。",
  hub_quota_unavailable: "Antigravity 服务没有返回可用额度。",
  invalid_quota_account: "账号标识无效或已保留。",
  fetch_failed: "无法获取官方额度。",
  history_unavailable: "无法读取测算历史。",
  io_error: "无法写入测算记录。",
  no_active_calibration: "此窗口没有正在进行的测算。",
  no_codex_rate_limits: "未从 Codex 会话中发现额度记录。",
  no_credentials: "未找到可用的凭据。",
  quota_unavailable: "暂时无法获取额度。",
  read_only: "当前为只读模式。",
  samples_unavailable: "无法读取额度采样。",
  stale: "官方额度暂时无法更新，正在显示缓存。",
  stale_quota: "需要最近 5 分钟内的官方观测。起点已保留。",
  usage_account_unavailable: "本机用量无法归属到此账号，不能测算等效容量。",
  token_expired: "凭据已过期，请重新登录或更新 API 密钥。",
  window_not_found: "此账号没有该额度窗口。",
};

export function quotaMessage(code: string): string {
  if (code === "http_401" || code === "http_403") return "凭据无效或没有额度读取权限。";
  if (code.startsWith("http_")) return `官方额度请求失败（HTTP ${code.slice(5)}）。`;
  return MESSAGES[code] ?? code;
}

export function quotaError(error: unknown, fallback: string): string {
  return error instanceof Error ? quotaMessage(error.message) : fallback;
}
