/**
 * 图表指针几何：对齐 Chart.js / visx / Graphy 的成熟交互。
 *
 * - index 吸附：按 X 找最近刻度（tooltip / 日筛选）
 * - 折线命中：到折线折线段的最短距离（选中/高亮系列）
 */

export function nearestIndex(x, xs, maxDist = Infinity) {
  if (!Array.isArray(xs) || !xs.length) return null;
  if (!Number.isFinite(x)) return null;
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < xs.length; i++) {
    const d = Math.abs(xs[i] - x);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  if (!(bestDist <= maxDist)) return null;
  return best;
}

/** 相邻刻度间距的一半。 */
export function halfStep(xs) {
  if (!Array.isArray(xs) || xs.length < 2) return 24;
  let gap = Infinity;
  for (let i = 1; i < xs.length; i++) {
    const d = Math.abs(xs[i] - xs[i - 1]);
    if (d > 0 && d < gap) gap = d;
  }
  if (!Number.isFinite(gap)) return 24;
  return Math.max(8, gap * 0.45);
}

/** 点到线段的最短距离。 */
export function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (!(len2 > 0)) {
    return { dist: Math.hypot(px - x1, py - y1), t: 0 };
  }
  let t = ((px - x1) * dx + (py - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return {
    dist: Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy)),
    t,
  };
}

/**
 * 在多条折线中找距离指针最近的一条（含顶点与边）。
 * polylines: [{ key, points: [{ x, y, index }] }]
 * @returns {{ key: string, index: number, dist: number } | null}
 */
export function nearestOnPolylines(px, py, polylines, maxDist = Infinity) {
  if (!Array.isArray(polylines) || !polylines.length) return null;
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  let best = null;
  let bestDist = Infinity;
  for (const line of polylines) {
    const pts = line?.points;
    if (!Array.isArray(pts) || !pts.length) continue;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y)) continue;
      const dVertex = Math.hypot(px - a.x, py - a.y);
      if (dVertex < bestDist) {
        bestDist = dVertex;
        best = { key: line.key, index: a.index, dist: dVertex };
      }
      const b = pts[i + 1];
      if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y)) continue;
      const { dist, t } = distToSegment(px, py, a.x, a.y, b.x, b.y);
      if (dist < bestDist) {
        bestDist = dist;
        best = { key: line.key, index: t < 0.5 ? a.index : b.index, dist };
      }
    }
  }
  if (!best || !(best.dist <= maxDist)) return null;
  return best;
}
