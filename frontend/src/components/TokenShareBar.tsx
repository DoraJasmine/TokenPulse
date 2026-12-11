import type { Totals } from "../types";
import { fmtPct, fmtTokensCompact, TOKEN_TYPE_COLORS } from "../lib/format";

interface TokenShareBarProps {
  totals: Totals;
}

export function TokenShareBar({ totals }: TokenShareBarProps) {
  const segments = [
    { key: "input", label: "新增输入", value: totals.inputOther || 0, color: TOKEN_TYPE_COLORS.input },
    { key: "cacheRead", label: "缓存读取", value: totals.inputCacheRead || 0, color: TOKEN_TYPE_COLORS.cacheRead },
    { key: "cacheWrite", label: "缓存写入", value: totals.inputCacheCreation || 0, color: TOKEN_TYPE_COLORS.cacheWrite },
    { key: "output", label: "模型输出", value: totals.output || 0, color: TOKEN_TYPE_COLORS.output },
  ];
  const total = segments.reduce((sum, seg) => sum + seg.value, 0);

  return (
    <div className="rounded-lg border border-border/60 bg-card/60 px-4 py-3.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="t-label">Token 类型构成</span>
        <span className="t-caption num">{fmtTokensCompact(total)} 总计</span>
      </div>
      <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-secondary/80">
        {segments.map((seg) => {
          const ratio = total > 0 ? seg.value / total : 0;
          if (ratio <= 0) return null;
          return (
            <div
              key={seg.key}
              style={{ width: `${Math.max(ratio * 100, 0.8)}%`, backgroundColor: seg.color }}
              title={`${seg.label}: ${fmtTokensCompact(seg.value)} (${fmtPct(ratio)})`}
            />
          );
        })}
      </div>
      <div className="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-4">
        {segments.map((seg) => {
          const ratio = total > 0 ? seg.value / total : 0;
          return (
            <div key={seg.key} className="flex items-center justify-between gap-2 text-xs">
              <span className="flex items-center gap-1.5 text-muted-foreground">
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: seg.color }} />
                <span>{seg.label}</span>
              </span>
              <span className="num text-foreground">
                {fmtTokensCompact(seg.value)}
                <span className="ml-1 text-[11px] text-muted-foreground">{fmtPct(ratio)}</span>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
