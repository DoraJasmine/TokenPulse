import { fetchJson } from "./api";
import { isOneTimeWindow } from "./quotaPresentation";

/** The amounts a window's percentage was computed from, when the source reports them. */
export interface QuotaWindowAmounts {
  used: number;
  total: number;
  /** What the amounts count, such as `token`. */
  unit: string;
}

export interface QuotaWindow {
  kind: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  amounts?: QuotaWindowAmounts | null;
}

export interface QuotaBalanceDetail {
  label: string;
  value: string;
}

/** What an account still holds, in one currency. */
export interface QuotaBalance {
  /** Three-letter currency code, such as `CNY`. */
  currency: string;
  total: number;
  /** The part that was given rather than paid for, when the source says. */
  granted?: number | null;
  /** The part that was paid for, when the source says. */
  toppedUp?: number | null;
  /** Optional total/nominal ceiling when the balance has a known upper bound. */
  limit?: number | null;
  /** Optional label when one account card carries multiple balances. */
  label?: string | null;
  /** Optional subtitle shown below the balance value. */
  caption?: string | null;
  /** Optional structured detail rows shown in the hover card. */
  details?: QuotaBalanceDetail[] | null;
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
  /** Money the account still holds. Such a card carries no windows. */
  balances?: QuotaBalance[] | null;
  device?: string;
  deviceLabel?: string;
  accountState?: QuotaAccountState | null;
  /** How this card arrived (`local`, `remote-node`, `sync-peer`), distinct from `source`. */
  transportSource?: string | null;
  /** Unified health state computed by the backend projector. */
  freshness?: "live" | "recorded" | "cached" | "expired" | "unavailable" | null;
  /** Latest probe/refresh error code, orthogonal to any cached reading. */
  lastError?: string | null;
}

/** A usable card exists, cards exist but none is usable, or there is no card. */
export type QuotaToolStatus = "available" | "unavailable" | "absent";

export interface QuotaToolCapabilities {
  mode: "active_window" | "active_balance" | "passive_window";
  configurable: boolean;
  supportsAttribution: boolean;
}

/** One registered provider as the display switches list it, hidden ones included. */
export interface QuotaToolState {
  provider: string;
  tool: string;
  label: string;
  hidden: boolean;
  status: QuotaToolStatus;
  /** Cards before hiding. */
  accounts: number;
  capabilities?: QuotaToolCapabilities;
}

/**
 * How the quota reading omp recorded for an account was resolved. omp has no
 * plan of its own; an account may also have a native quota card.
 */
export type OmpReadingStatus =
  /** The native card is usable and at least as new; it is what the page shows. */
  | "merged"
  /** A newer reading from another source is already stored. */
  | "stored_newer"
  /** The native card is unavailable, so the omp reading stands in for it. */
  | "in_use"
  /** Only omp reports this account. */
  | "standalone"
  /** Every window of the reading has reset. */
  | "expired";

/** One account omp recorded a reading for in the last day. */
export interface OmpAccountState {
  provider: string;
  label: string;
  accountKey: string;
  /** When omp recorded the reading. */
  recordedAt: string;
  /** Windows of the reading that have not reset yet. */
  windows: number;
  status: OmpReadingStatus;
}

export interface QuotaSnapshot {
  providers: ProviderQuota[];
  historicalProviders?: ProviderQuota[];
  devices?: QuotaDevice[];
  hiddenQuotaCards: string[];
  hiddenHistoricalQuotaCards?: string[];
  quotaTools?: QuotaToolState[];
  ompAccounts?: OmpAccountState[];
  fetchedAt: string;
  lastSampledAt?: string | null;
  sampleError?: string | null;
}

export interface ToolUsageShare {
  tool: string;
  label: string;
  tokens: number;
  costCny: number;
  share: number;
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
  selectedUsageTokens?: number | null;
  selectedUsageCostCny?: number | null;
  selectedUsageShare?: number | null;
  totalUsageTokens?: number | null;
  totalUsageCostCny?: number | null;
  contributingTools?: ToolUsageShare[];
  devices?: string[];
  planType?: string | null;
}

export interface QuotaConsumptionResponse {
  from: number;
  to: number;
  filteredByTools?: boolean;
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

type QuotaWindowIdentity = Pick<ProviderQuota, "provider" | "accountKey"> & { window: string };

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
  opts?: { device?: string },
): Promise<QuotaSnapshot> {
  const sp = new URLSearchParams();
  if (opts?.device && opts.device !== "all") sp.set("device", opts.device);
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
    tools?: string[];
  },
  signal?: AbortSignal,
): Promise<QuotaConsumptionResponse> {
  const sp = new URLSearchParams();
  if (params.range && params.range !== "custom") sp.set("range", params.range);
  if (params.day) sp.set("day", params.day);
  if (params.from != null) sp.set("from", String(params.from));
  if (params.to != null) sp.set("to", String(params.to));
  if (params.provider) sp.set("provider", params.provider);
  if (params.tools && params.tools.length > 0) sp.set("tools", params.tools.join(","));
  if (params.device && params.device !== "all") sp.set("device", params.device);
  const qs = sp.toString();
  return fetchJson<QuotaConsumptionResponse>(`/api/quota/consumption${qs ? `?${qs}` : ""}`, {
    signal,
  });
}

export interface AliyunQuotaConfig {
  configured: boolean;
  label: string;
  accessKeyIdMasked: string;
  hasAccessKeySecret: boolean;
}

export interface RemoteQuotaConfig {
  codexQuotaOauth: boolean;
  enableAgyCliQuota?: boolean;
  hasKimiApiKey: boolean;
  kimiQuotaAccounts: { accountKey: string; label: string; hasApiKey: boolean }[];
  aliyunQuota?: AliyunQuotaConfig;
  hiddenQuotaTools?: string[];
  hiddenQuotaCards?: string[];
  quotaTools?: QuotaToolState[];
  ompAccounts?: OmpAccountState[];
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

type QuotaCardIdentity = Pick<ProviderQuota, "tool" | "accountKey"> & { provider?: string };

export function canonicalCardVisibilityKey(provider: QuotaCardIdentity): string {
  return provider.provider ? `${provider.provider}::${provider.accountKey}` : provider.accountKey;
}

export function accountVisibilityKeys({ provider, tool, accountKey }: QuotaCardIdentity): string[] {
  const keys = provider
    ? [`${provider}::${accountKey}`, accountKey, `${tool}:${accountKey}`]
    : [accountKey, `${tool}:${accountKey}`];
  if (accountKey.endsWith(":default")) {
    keys.push(`${tool}:default`);
    if (provider) keys.push(`${provider}:default`);
  }
  return Array.from(new Set(keys));
}

export function isQuotaCardHidden(hidden: readonly string[], provider: QuotaCardIdentity): boolean {
  return hidden.includes(provider.tool) || accountVisibilityKeys(provider).some((key) => hidden.includes(key));
}

export function setQuotaCardVisible(
  hidden: readonly string[],
  provider: QuotaCardIdentity,
  providers: readonly QuotaCardIdentity[],
  visible: boolean,
): string[] {
  const next = new Set(hidden);
  if (visible) {
    for (const key of accountVisibilityKeys(provider)) next.delete(key);
    if (next.delete(provider.tool)) {
      for (const sibling of providers) {
        if (sibling.tool === provider.tool && sibling.accountKey !== provider.accountKey) {
          next.add(canonicalCardVisibilityKey(sibling));
        }
      }
    }
  } else {
    next.add(canonicalCardVisibilityKey(provider));
  }
  return [...next];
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
  if (label === "Monthly" || (!label && kind === "monthly")) return "每月";
  if (label === "Monthly code" || kind === "bucket:month-code" || kind === "bucket:month_code") {
    return "月度 · Code";
  }
  if (label === "One-time" || (!label && isOneTimeWindow(kind))) return "一次性额度";
  return label || kind;
}

const MESSAGES: Record<string, string> = {
  agy_cli_unavailable: "未找到 agy CLI 或查询超时，请确认本机已安装并登录 agy。",
  cached_hub_not_running: "未检测到运行中的 Antigravity 服务，以下为上次保存的额度缓存。",
  cached_hub_unavailable: "Antigravity 服务暂未返回最新额度，以下为上次保存的额度缓存。",
  cached_fetch_failed: "实时额度请求失败，以下为上次保存的额度缓存。",
  cached_timeout: "实时额度请求超时，以下为上次保存的额度缓存。",
  balance_unavailable: "DeepSeek 账号当前不可用，请检查账号状态。",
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
  no_active_plan: "ZCode 当前没有生效中的套餐。",
  no_recent_record: "最近一天没有 ZCode 的额度记录，打开 ZCode 后会自动更新。",
  log_read_failed: "无法读取该工具的本地额度日志，请检查文件权限。",
  plan_unrecognised: "ZCode 返回了套餐，但本版本无法识别它的额度周期。",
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
    const msg = error.message.trim();
    const apiMatch = /^API \d+:\s*([a-z0-9_]+)$/i.exec(msg)?.[1];
    if (apiMatch) return quotaMessage(apiMatch);
    if (Object.hasOwn(MESSAGES, msg) || /^http_\d+$/i.test(msg)) {
      return quotaMessage(msg.toLowerCase());
    }
    const httpMatch = /^HTTP\s+(\d+)$/i.exec(msg)?.[1];
    if (httpMatch) return quotaMessage(`http_${httpMatch}`);
    if (msg) return msg;
  }
  return fallback;
}
