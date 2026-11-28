/** Shared quota helpers for Home limits, Quota overview, and QuotaCard. */

export const QUOTA_TOOLS = [
  { tool: "kimi-code", titleKey: "quotaTitle", hintKey: "quotaHint" },
  { tool: "codex", titleKey: "codexQuotaTitle", hintKey: "codexQuotaHint" },
  { tool: "antigravity", titleKey: "antigravityQuotaTitle", hintKey: "antigravityQuotaHint" },
];

export const REASON_KEY = {
  token_expired: "quotaTokenExpired",
  no_credentials: "quotaTokenExpired",
  hub_not_running: "antigravityQuotaHubDown",
  hub_not_found: "antigravityQuotaHubDown",
  service_unavailable: "antigravityQuotaHubDown",
};

export function windowLabel(w, t) {
  if (w?.label) return w.label;
  return w?.kind === "session" ? t("quota5h") : t("quotaWeekly");
}

export function windowKey(w, index = 0) {
  return w?.bucketId || `${w?.kind || "w"}:${w?.label || index}`;
}

export function sortWindows(windows) {
  const rank = (w) => (w?.kind === "session" ? 0 : w?.kind === "weekly" ? 1 : 2);
  return [...(windows || [])].sort(
    (a, b) => rank(a) - rank(b) || String(a?.label || "").localeCompare(String(b?.label || ""))
  );
}

export function countdown(targetIso, nowMs) {
  const target = Date.parse(targetIso);
  if (!Number.isFinite(target)) return null;
  const diff = Math.max(0, target - nowMs);
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hrs < 48) return rem ? `${hrs}h ${rem}m` : `${hrs}h`;
  return `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
}

export function formatCny(value, locale) {
  if (!Number.isFinite(value)) return "—";
  const formatted = new Intl.NumberFormat(locale === "zh" ? "zh-CN" : "en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
  return locale === "zh" ? `¥${formatted}` : `CNY ${formatted}`;
}

export function remainingPercent(w) {
  return Math.max(0, Math.min(100, 100 - Math.round(w?.usedPercent || 0)));
}

export function reasonText(quota, t) {
  const key = REASON_KEY[quota?.reason];
  if (key) return t(key);
  const reason = quota?.reason || "";
  if (reason.startsWith("http_")) return `HTTP ${reason.slice(5)}`;
  return reason || "—";
}

/** Threshold colors for remaining % (QuotaCard / default bar). */
export function remainingBarClass(pct) {
  if (pct <= 20) return "bg-destructive";
  if (pct <= 50) return "bg-warning";
  return "bg-success";
}
