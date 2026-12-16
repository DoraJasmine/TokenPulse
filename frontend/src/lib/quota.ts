import { fetchJson } from "./api";

export interface QuotaWindow {
  kind: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
}

export interface QuotaDevice {
  id: string;
  label: string;
  source: "local" | "remote-node" | "sync" | string;
}

export type ResetCreditDetailState =
  | "not_requested"
  | "available"
  | "partial"
  | "unavailable"
  | "sign_in_expired";

export interface ResetCreditExpiry {
  count: number;
  expiresAt: string | null;
}

export interface ResetCredits {
  availableCount: number;
  observedAt: string;
  detailState: ResetCreditDetailState;
  nextExpiryAt?: string | null;
  expiringWithin7d?: number | null;
  expires?: ResetCreditExpiry[] | null;
}

export type QuotaAccountState = "current" | "switched" | "signed-out" | "cached";

export interface ProviderQuota {
  provider: string;
  tool: string;
  label: string;
  available: boolean;
  reason: string | null;
  source: string | null;
  planType: string | null;
  creditsBalance: number | null;
  resetCredits?: ResetCredits | null;
  accountKey: string;
  fetchedAt: string | null;
  windows: QuotaWindow[];
  device?: string;
  deviceLabel?: string;
  accountState?: QuotaAccountState | null;
}

export interface CapacityTarget {
  window: string;
  cacheHitRate: number;
  confidence?: string;
  confidenceScore: number;
  sampleCount: number;
  outlierCount?: number;
  percentSpan?: number;
  method?: string;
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
  totalTokens?: number | null;
}

export interface QuotaToolOption {
  id: string;
  label: string;
}

export interface QuotaEstimationSourceConfig {
  devices: string[];
  tools: string[];
}

export interface QuotaSnapshot {
  providers: ProviderQuota[];
  historicalProviders?: ProviderQuota[];
  devices?: QuotaDevice[];
  availableTools?: QuotaToolOption[];
  estimationSources?: Record<string, QuotaEstimationSourceConfig>;
  deviceScope?: string;
  capacity: Record<string, { targets: CapacityTarget[] }>;
  activeCalibrations: CalibrationSession[];
  hiddenQuotaCards: string[];
  hiddenHistoricalQuotaCards?: string[];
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
  inRangeSampleCount?: number;
  hasOfflineGap?: boolean;
  sampleCoverage: "full" | "partial" | "none";
  usageTokens: number | null;
  usageCostCny: number | null;
  devices?: string[];
  planType?: string | null;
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
  device?: string;
}

export type QuotaHours = 6 | 24 | 168 | 720;
export type CalibrationAction = "start" | "end" | "cancel";

type QuotaWindowIdentity = Pick<ProviderQuota, "provider" | "accountKey"> & { window: string };

export const CACHE_TARGETS = [0.85, 0.9, 0.95, 0.98] as const;

export function providerCardId(provider: Pick<ProviderQuota, "accountKey" | "device">): string {
  return `${provider.device || "local"}::${provider.accountKey}`;
}

export function isHistoricalProvider(provider: Pick<ProviderQuota, "accountState">): boolean {
  return (
    provider.accountState === "switched" ||
    provider.accountState === "signed-out" ||
    provider.accountState === "cached"
  );
}

export function historicalCardKey(provider: Pick<ProviderQuota, "provider" | "accountKey">): string {
  return `${provider.provider}::${provider.accountKey}`;
}

export function removeHistoricalQuotaAccount(
  provider: string,
  accountKey: string,
): Promise<{ ok: boolean; removed: boolean }> {
  return fetchJson("/api/quota/historical/remove", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider, accountKey }),
  });
}

export function fetchQuota(
  refresh: boolean,
  signal: AbortSignal,
  opts?: { device?: string; deviceScope?: string },
): Promise<QuotaSnapshot> {
  const sp = new URLSearchParams();
  if (opts?.device && opts.device !== "all") sp.set("device", opts.device);
  if (opts?.deviceScope && opts.deviceScope !== "all") sp.set("deviceScope", opts.deviceScope);
  const qs = sp.toString();
  if (refresh) {
    return fetchJson(`/api/quota/refresh${qs ? `?${qs}` : ""}`, { method: "POST", signal });
  }
  return fetchJson(`/api/quota${qs ? `?${qs}` : ""}`, { signal });
}

export function fetchQuotaConsumption(
  params: {
    device?: string;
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
  if (params.device && params.device !== "all") sp.set("device", params.device);
  const qs = sp.toString();
  return fetchJson<QuotaConsumptionResponse>(`/api/quota/consumption${qs ? `?${qs}` : ""}`, {
    signal,
  });
}

export interface RemoteQuotaConfig {
  codexQuotaOauth: boolean;
  enableAgyCliQuota?: boolean;
  hasKimiApiKey: boolean;
  kimiQuotaAccounts: { accountKey: string; label: string; hasApiKey: boolean }[];
}

export function fetchRemoteQuotaConfig(
  device: string,
  signal?: AbortSignal,
): Promise<RemoteQuotaConfig> {
  return fetchJson<RemoteQuotaConfig>(
    `/api/remote-node/peer/${encodeURIComponent(device)}/quota/config`,
    { signal },
  );
}

export function saveRemoteQuotaConfig(
  device: string,
  patch: Record<string, unknown>,
): Promise<RemoteQuotaConfig> {
  return fetchJson<RemoteQuotaConfig>(
    `/api/remote-node/peer/${encodeURIComponent(device)}/quota/config`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    },
  );
}

export async function fetchQuotaSamples(
  { provider, accountKey, window }: QuotaWindowIdentity,
  hours: QuotaHours,
  signal: AbortSignal,
  opts?: { device?: string; changesOnly?: boolean },
): Promise<QuotaSample[]> {
  const params = new URLSearchParams({ provider, accountKey, window, hours: String(hours) });
  if (opts?.device) params.set("device", opts.device);
  if (opts?.changesOnly) params.set("changesOnly", "1");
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

export function saveQuotaEstimationSources(
  accountKey: string,
  devices: string[],
  tools: string[],
): Promise<{
  ok: boolean;
  estimationSources: Record<string, QuotaEstimationSourceConfig>;
}> {
  return fetchJson("/api/quota/estimation-sources", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountKey, devices, tools }),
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
  const threshold = tool === "kimi-code" ? 95 : tool === "codex" || tool === "antigravity" ? 80 : null;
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

export function confidenceBadge(score: number, sampleCount: number): { label: string; tone: string } {
  if (sampleCount === 0) return { label: "样本不足", tone: "bg-secondary text-muted-foreground" };
  if (score >= 85) return { label: `高 · ${score} 分`, tone: "bg-success/15 text-success" };
  if (score >= 60) return { label: `中 · ${score} 分`, tone: "bg-primary/15 text-primary" };
  return { label: `低 · ${score} 分`, tone: "bg-warning/15 text-warning" };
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
  agy_cli_unavailable: "未找到 agy CLI 或查询超时，请确认本机已安装并登录 agy。",
  cached_hub_not_running: "未检测到运行中的 Antigravity 服务，以下为上次保存的额度缓存。",
  cached_hub_unavailable: "Antigravity 服务暂未返回最新额度，以下为上次保存的额度缓存。",
  cached_fetch_failed: "实时额度请求失败，以下为上次保存的额度缓存。",
  cached_timeout: "实时额度请求超时，以下为上次保存的额度缓存。",
  calibration_failed: "提交测算失败。",
  calibration_already_active: "此窗口已有正在进行的测算。",
  calibration_delta_too_low: "额度至少增加 1 个百分点后才能完成测算。起点已保留。",
  calibration_too_short: "测算至少持续 5 分钟。起点已保留。",
  calibration_usage_too_low: "此区间需至少 10,000 Token。起点已保留。",
  calibration_window_reset: "额度窗口已重置。请取消本次测算并重新开始。",
  cli_not_installed: "未检测到对应的命令行工具，请先安装并登录。",
  credentials_corrupted: "登录凭据文件损坏或格式无效，请重新登录。",
  credentials_expired: "登录凭据已过期，请重新登录。",
  credentials_read_failed: "无法读取登录凭据，请检查文件权限。",
  empty: "官方接口没有返回额度窗口。",
  hub_not_running: "未发现正在运行的 Antigravity 服务。",
  hub_quota_unavailable: "Antigravity 服务没有返回可用额度。",
  invalid_quota_account: "账号标识无效或已保留。",
  fetch_failed: "无法获取官方额度。",
  history_unavailable: "无法读取测算历史。",
  io_error: "无法写入测算记录。",
  no_active_calibration: "当前没有进行中的测算。",
  no_auth: "未找到登录状态，请先完成登录。",
  no_codex_rate_limits: "尚未检测到 Codex 额度信息。",
  no_credentials: "未找到登录凭据。",
  no_rollout: "未找到本地 Codex 会话记录。",
  not_signed_in: "尚未登录对应工具账号，请登录后重试。",
  oauth_disabled_no_rollout: "未开启 Codex OAuth 查询，且本地暂无可用会话额度记录。",
  quota_unavailable: "当前无法获取最新官方额度。",
  read_only: "只读模式下无法修改额度设置或测算。",
  refresh_http_error: "登录凭证刷新服务返回错误，请稍后重试或重新登录。",
  refresh_persist_failed: "刷新后的登录凭证写入失败，请检查文件权限。",
  refresh_request_failed: "登录凭证刷新请求失败，请检查网络连接。",
  rollout_empty: "已有 Codex 会话中暂未包含额度字段。",
  rollout_read_failed: "无法读取 Codex 本地会话文件。",
  stale: "暂未获取到最新数据，以下为上次缓存。",
  stale_quota: "官方额度已过期，请刷新后重试。",
  timeout: "查询官方额度超时，请检查网络连接或稍后重试。",
  unauthorized: "登录状态已失效，请重新登录。",
  usage_account_unavailable: "此账号没有可归属的本机用量，无法测算等效容量。",
  window_not_found: "当前官方额度不包含此窗口。",
};

export function quotaMessage(code: string): string {
  if (code.startsWith("http_")) return `官方额度接口返回错误（HTTP ${code.slice(5)}）。`;
  return MESSAGES[code] ?? `操作未能完成（${code}）。`;
}

export function quotaError(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    const code = /^API \d+:\s*([a-z0-9_]+)$/i.exec(error.message)?.[1];
    if (code) return quotaMessage(code);
    if (error.message.trim()) return error.message;
  }
  return fallback;
}
