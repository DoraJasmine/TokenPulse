/** Shared range presets for 总览 + 洞察 (calendar days except rolling 24h). */

export const RANGE_PRESETS = [
  { value: "today", labelKey: "rangeToday" },
  { value: "24h", labelKey: "range24h" },
  { value: "7d", labelKey: "range7d" },
  { value: "30d", labelKey: "range30d" },
  { value: "all", labelKey: "rangeAll" },
];

const VALID = new Set(RANGE_PRESETS.map((r) => r.value));

/** Migrate legacy prefs (`90d` → `all`). */
export function normalizeRange(value, fallback = "7d") {
  if (value === "90d") return "all";
  if (VALID.has(value)) return value;
  return fallback;
}

/**
 * Inclusive local-day heat/trend window length for a top-bar range.
 * today/24h still show a 7-day calendar strip so the GitHub grid is usable.
 */
export function chartDaysForRange(range) {
  if (range === "7d") return 7;
  if (range === "30d" || range === "all") return 30;
  return 7;
}

/** [from, to) epoch ms for records queries. Optional dayFilter (YYYY-MM-DD) intersects. */
export function rangeBounds(range, nowMs = Date.now(), dayFilter = null) {
  const end = nowMs + 1;
  let from = 0;
  if (range === "today") {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    from = d.getTime();
  } else if (range === "24h") {
    from = nowMs - 24 * 3600_000;
  } else if (range === "7d") {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - 6);
    from = d.getTime();
  } else if (range === "30d") {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - 29);
    from = d.getTime();
  }

  if (dayFilter && /^\d{4}-\d{2}-\d{2}$/.test(dayFilter)) {
    const [y, m, day] = dayFilter.split("-").map(Number);
    const dayStart = new Date(y, m - 1, day, 0, 0, 0, 0).getTime();
    const dayEnd = dayStart + 86400_000;
    return {
      from: Math.max(from, dayStart),
      to: Math.min(end, dayEnd),
    };
  }
  return { from, to: end };
}
