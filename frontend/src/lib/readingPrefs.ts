export type ReadingWidth = "narrow" | "medium" | "wide" | "full";
export type ReadingSpacing = "compact" | "normal" | "loose";
export type ReadingViewMode = "markdown" | "plain";

export interface ReadingPrefs {
  size: number;
  leading: number;
  code: number;
  width: ReadingWidth;
  spacing: ReadingSpacing;
  wrap: boolean;
  viewMode: ReadingViewMode;
}

export const READING_PREFS_KEY = "tp.session.readingPrefs.v1";

export const DEFAULT_READING_PREFS: ReadingPrefs = {
  size: 13.5,
  leading: 1.7,
  code: 12,
  width: "medium",
  spacing: "normal",
  wrap: false,
  viewMode: "markdown",
};

export const READING_WIDTH_MAP: Record<ReadingWidth, string> = {
  narrow: "42rem",
  medium: "56rem",
  wide: "70rem",
  full: "100%",
};

export const READING_GAP_MAP: Record<ReadingSpacing, string> = {
  compact: "0.75rem",
  normal: "1.25rem",
  loose: "1.85rem",
};

const VALID_WIDTHS = new Set<ReadingWidth>(["narrow", "medium", "wide", "full"]);
const VALID_SPACINGS = new Set<ReadingSpacing>(["compact", "normal", "loose"]);
const VALID_VIEW_MODES = new Set<ReadingViewMode>(["markdown", "plain"]);

function clampStep(value: unknown, min: number, max: number, step: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const clamped = Math.max(min, Math.min(max, value));
  const snapped = Math.round(clamped / step) * step;
  return Number(snapped.toFixed(2));
}

export function normalizeReadingPrefs(raw: unknown): ReadingPrefs {
  if (!raw || typeof raw !== "object") return DEFAULT_READING_PREFS;
  const obj = raw as Record<string, unknown>;
  return {
    size: clampStep(obj.size, 12, 20, 0.5, DEFAULT_READING_PREFS.size),
    leading: clampStep(obj.leading, 1.4, 2.1, 0.1, DEFAULT_READING_PREFS.leading),
    code: clampStep(obj.code, 11, 16, 0.5, DEFAULT_READING_PREFS.code),
    width: VALID_WIDTHS.has(obj.width as ReadingWidth)
      ? (obj.width as ReadingWidth)
      : DEFAULT_READING_PREFS.width,
    spacing: VALID_SPACINGS.has(obj.spacing as ReadingSpacing)
      ? (obj.spacing as ReadingSpacing)
      : DEFAULT_READING_PREFS.spacing,
    wrap: typeof obj.wrap === "boolean" ? obj.wrap : DEFAULT_READING_PREFS.wrap,
    viewMode: VALID_VIEW_MODES.has(obj.viewMode as ReadingViewMode)
      ? (obj.viewMode as ReadingViewMode)
      : DEFAULT_READING_PREFS.viewMode,
  };
}

export function loadReadingPrefs(): ReadingPrefs {
  try {
    const raw = localStorage.getItem(READING_PREFS_KEY);
    if (!raw) return DEFAULT_READING_PREFS;
    return normalizeReadingPrefs(JSON.parse(raw));
  } catch {
    return DEFAULT_READING_PREFS;
  }
}

export function saveReadingPrefs(prefs: ReadingPrefs): void {
  try {
    localStorage.setItem(READING_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore storage quota / privacy errors */
  }
}

export function filterTocPrompts<T extends { label: string }>(
  items: readonly T[],
  rawQuery: string,
): T[] {
  const terms = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length === 0) return [...items];
  return items.filter((item) => {
    const haystack = item.label.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export function computeQuestionHueIndex(promptOrdinalZeroBased: number): number {
  const count = 6;
  return ((promptOrdinalZeroBased % count) + count) % count;
}

export function buildSearchHitTicks(
  hitPositions: readonly number[],
  maxSlots: number,
): Array<{ percent: number; count: number }> {
  const slots = Math.max(1, Math.floor(maxSlots));
  const buckets = new Map<number, number>();
  for (const pct of hitPositions) {
    const clamped = Math.max(0, Math.min(100, pct));
    const slot = Math.min(slots - 1, Math.floor((clamped / 100) * slots));
    buckets.set(slot, (buckets.get(slot) ?? 0) + 1);
  }
  return Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([slot, count]) => ({
      percent: slots === 1 ? 50 : (slot / (slots - 1)) * 100,
      count,
    }));
}
