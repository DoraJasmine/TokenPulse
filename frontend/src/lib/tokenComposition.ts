import { TOKEN_TYPE_COLORS } from "./format.ts";
import type { Totals } from "../types.ts";

export interface TokenCompositionSegment {
  key: "cacheRead" | "cacheWrite" | "input" | "output";
  label: string;
  value: number;
  ratio: number;
  color: string;
}

export interface TokenCompositionSummary {
  total: number;
  segments: TokenCompositionSegment[];
}

function nonNegativeFinite(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Compute true proportional token composition across the 4 billing buckets.
 * Uses exact segment ratios summing to the 4-bucket denominator without artificial minimum bar floors.
 */
export function computeTokenComposition(
  totals: Pick<Totals, "inputCacheRead" | "inputCacheCreation" | "inputOther" | "output">,
): TokenCompositionSummary {
  const raw = [
    {
      key: "cacheRead" as const,
      label: "缓存读取",
      value: nonNegativeFinite(totals.inputCacheRead),
      color: TOKEN_TYPE_COLORS.cacheRead,
    },
    {
      key: "cacheWrite" as const,
      label: "缓存写入",
      value: nonNegativeFinite(totals.inputCacheCreation),
      color: TOKEN_TYPE_COLORS.cacheWrite,
    },
    {
      key: "input" as const,
      label: "新增输入",
      value: nonNegativeFinite(totals.inputOther),
      color: TOKEN_TYPE_COLORS.input,
    },
    {
      key: "output" as const,
      label: "模型输出",
      value: nonNegativeFinite(totals.output),
      color: TOKEN_TYPE_COLORS.output,
    },
  ];
  const total = raw.reduce((sum, seg) => sum + seg.value, 0);
  return {
    total,
    segments: raw.map((seg) => ({
      ...seg,
      ratio: total > 0 ? seg.value / total : 0,
    })),
  };
}
