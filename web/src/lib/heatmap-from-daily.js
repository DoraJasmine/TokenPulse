/** Build a GitHub-style heatmap payload from usageQuery.daily rows (workspace-aware). */

function dayKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function hitRate(t) {
  const denom = (t.inputOther || 0) + (t.inputCacheRead || 0) + (t.inputCacheCreation || 0);
  return denom > 0 ? (t.inputCacheRead || 0) / denom : typeof t.cacheHitRate === "number" ? t.cacheHitRate : 0;
}

/**
 * @param {Array<{date:string,totalTokens?:number,requests?:number,cost?:number,costCny?:number,cacheHitRate?:number,inputOther?:number,output?:number,inputCacheRead?:number,inputCacheCreation?:number}>} daily
 * @param {7|30} rangeDays
 */
export function heatmapFromDaily(daily, rangeDays = 30, nowMs = Date.now()) {
  const weeks = Math.max(2, Math.ceil(rangeDays / 7) + 1);
  const byDay = new Map();
  for (const row of daily || []) {
    if (row && row.date) byDay.set(row.date, row);
  }

  const end = new Date(nowMs);
  end.setHours(0, 0, 0, 0);
  const start = new Date(end);
  start.setDate(start.getDate() - (weeks * 7 - 1));
  start.setDate(start.getDate() - start.getDay());

  // Only keep the last `rangeDays` calendar days as "in range"; earlier cells stay empty for grid align.
  const rangeStart = new Date(end);
  rangeStart.setDate(rangeStart.getDate() - (rangeDays - 1));
  const rangeStartKey = dayKey(rangeStart.getTime());

  const cells = [];
  const cursor = new Date(start);
  const startUtc = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  let maxTokens = 0;
  while (cursor.getTime() <= end.getTime() + 24 * 3600_000 - 1) {
    const key = dayKey(cursor.getTime());
    const t = key >= rangeStartKey ? byDay.get(key) : null;
    const totalTokens = t
      ? t.totalTokens ||
        (t.inputOther || 0) + (t.output || 0) + (t.inputCacheRead || 0) + (t.inputCacheCreation || 0)
      : 0;
    if (totalTokens > maxTokens) maxTokens = totalTokens;
    const dayDiff = Math.round(
      (Date.UTC(cursor.getFullYear(), cursor.getMonth(), cursor.getDate()) - startUtc) / 86400_000
    );
    cells.push({
      date: key,
      dow: cursor.getDay(),
      weekIndex: Math.floor(dayDiff / 7),
      requests: t ? t.requests || 0 : 0,
      totalTokens,
      costCny: t ? t.costCny ?? 0 : 0,
      cost: t ? t.cost : undefined,
      cacheHitRate: t ? hitRate(t) : 0,
    });
    cursor.setDate(cursor.getDate() + 1);
    if (cells.length > weeks * 7 + 7) break;
  }

  const levels = cells.map((c) => {
    if (!c.totalTokens || maxTokens <= 0) return { ...c, level: 0 };
    const ratio = c.totalTokens / maxTokens;
    let level = 1;
    if (ratio > 0.75) level = 4;
    else if (ratio > 0.5) level = 3;
    else if (ratio > 0.25) level = 2;
    return { ...c, level };
  });

  const monthLabels = [];
  let lastMonth = "";
  for (const c of levels) {
    const m = c.date.slice(0, 7);
    if (m !== lastMonth) {
      monthLabels.push({ weekIndex: c.weekIndex, label: c.date.slice(5, 7) });
      lastMonth = m;
    }
  }

  return {
    weeks,
    start: dayKey(start.getTime()),
    end: dayKey(end.getTime()),
    maxTokens,
    cells: levels,
    monthLabels,
  };
}
