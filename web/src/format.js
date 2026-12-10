export function fmtInt(n, locale = "en") {
  return new Intl.NumberFormat(locale === "zh" ? "zh-CN" : "en-US").format(
    Math.round(Number(n) || 0)
  );
}

export function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "K";
  return String(Math.round(v));
}

/** T3Code-style compact tokens: 3 significant digits, no decimals — 625M, 41.6M, 2.40M */
export function fmtTokensCompact(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) {
    const b = v / 1e9;
    return (b >= 100 ? Math.round(b) : b >= 10 ? b.toFixed(0) : b.toFixed(1)) + "B";
  }
  if (v >= 1e6) {
    const m = v / 1e6;
    return (m >= 100 ? Math.round(m) : m >= 10 ? m.toFixed(1) : m.toFixed(2)) + "M";
  }
  if (v >= 1e3) {
    const k = v / 1e3;
    return (k >= 100 ? Math.round(k) : k >= 10 ? k.toFixed(0) : k.toFixed(1)) + "K";
  }
  return String(Math.round(v));
}

export function fmtUsd(n) {
  const v = Number(n) || 0;
  if (v === 0) return "$0.00";
  if (v < 0.01) return "$" + v.toFixed(4);
  if (v < 1) return "$" + v.toFixed(3);
  return "$" + v.toFixed(2);
}

export function fmtPct(n) {
  return ((Number(n) || 0) * 100).toFixed(1) + "%";
}

/**
 * Cache hit rate for a usage row: cache reads over all input tokens.
 * Rows from /api/usage/records carry the token buckets but not a precomputed
 * rate, so callers that show a percentage must derive it (matching
 * aggregate.js hitRate()).
 */
export function hitRateOf(row) {
  if (!row) return 0;
  const denom = (row.inputOther || 0) + (row.inputCacheRead || 0) + (row.inputCacheCreation || 0);
  if (denom > 0) return (row.inputCacheRead || 0) / denom;
  return typeof row.cacheHitRate === "number" ? row.cacheHitRate : 0;
}

export function fmtTime(ms, locale = "en") {
  if (!ms) return "—";
  return new Date(ms).toLocaleString(locale === "zh" ? "zh-CN" : "en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

/** Compact table timestamp (no seconds) — fits narrow columns. */
export function fmtTimeShort(ms, locale = "en") {
  if (!ms) return "—";
  return new Date(ms).toLocaleString(locale === "zh" ? "zh-CN" : "en-US", {
    year: "2-digit",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** Credits (QoderCN CLI billing unit) */
export function fmtCredits(n) {
  const v = Number(n) || 0;
  if (v === 0) return "0";
  if (v < 1) return v.toFixed(3);
  return v.toFixed(2);
}

/** Generation speed in tok/s; null/undefined → "—" (no timing data). */
export function fmtSpeed(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "—";
  if (v >= 100) return String(Math.round(v));
  return v.toFixed(1);
}

/** First-token latency: ms under 1s, seconds above; null → "—".
 *  Pass `{ approx: true }` to prefix ≈ (session-log estimate). */
export function fmtTtft(ms, { approx = false } = {}) {
  const v = Number(ms);
  if (!Number.isFinite(v) || v <= 0) return "—";
  let body;
  if (v < 1000) body = `${Math.round(v)}ms`;
  else if (v < 60000) body = `${(v / 1000).toFixed(1)}s`;
  else body = `${Math.round(v / 60000)}m`;
  return approx ? `≈ ${body}` : body;
}

/** Format a value already converted by the API into the display currency.
 *  DoraMonitor ledger is CNY-first; default symbol is ¥ (not $). */
export function fmtMoney(value, { currency = "CNY", symbol = "¥" } = {}) {
  const v = Number(value) || 0;
  const sym = symbol || (currency === "USD" ? "$" : "¥");
  if (v === 0) return `${sym}0.00`;
  if (v < 0.01) return sym + v.toFixed(4);
  if (v < 1) return sym + v.toFixed(3);
  return sym + v.toFixed(2);
}
