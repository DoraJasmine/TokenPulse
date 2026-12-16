import type { Totals } from "../types";
import { fmtPct, fmtTokensCompact } from "../lib/format";
import { computeTokenComposition } from "../lib/tokenComposition";

interface TokenShareBarProps {
  totals: Totals;
  variant?: "default" | "compact";
}

export function TokenShareBar({ totals, variant = "default" }: TokenShareBarProps) {
  const { total, segments } = computeTokenComposition(totals);

  if (variant === "compact") {
    return (
      <figure className="min-w-0 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <figcaption className="t-label text-[12px]">Token 构成</figcaption>
          <span className="t-micro num">{fmtTokensCompact(total)} 合计</span>
        </div>
        <div
          className="tp-well-sub flex h-1.5 w-full overflow-hidden rounded-[4px]"
          role="img"
          aria-label="全局 Token 类型构成比例"
        >
          {segments.map((seg) => {
            if (seg.ratio <= 0) return null;
            return (
              <div
                key={seg.key}
                style={{ width: `${seg.ratio * 100}%`, backgroundColor: seg.color }}
                title={`${seg.label}: ${fmtTokensCompact(seg.value)} (${fmtPct(seg.ratio)})`}
              />
            );
          })}
        </div>
        <div className="tp-composition-legend">
          {segments.map((seg) => (
            <div
              key={seg.key}
              className="flex min-w-0 items-center justify-between gap-1.5 text-[11px]"
              title={`${seg.label}: ${fmtTokensCompact(seg.value)} (${fmtPct(seg.ratio)})`}
            >
              <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: seg.color }} />
                <span className="truncate">{seg.label}</span>
              </span>
              <span className="num shrink-0 font-medium text-foreground">{fmtPct(seg.ratio)}</span>
            </div>
          ))}
        </div>
      </figure>
    );
  }

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="t-label">Token 类型构成</span>
        <span className="t-caption num">{fmtTokensCompact(total)} 总计</span>
      </div>
      <div className="flex h-2.5 w-full overflow-hidden rounded-full tp-well-sub">
        {segments.map((seg) => {
          if (seg.ratio <= 0) return null;
          return (
            <div
              key={seg.key}
              style={{ width: `${seg.ratio * 100}%`, backgroundColor: seg.color }}
              title={`${seg.label}: ${fmtTokensCompact(seg.value)} (${fmtPct(seg.ratio)})`}
            />
          );
        })}
      </div>
      <div className="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-4">
        {segments.map((seg) => (
          <div key={seg.key} className="flex items-center justify-between gap-2 text-xs">
            <span className="flex items-center gap-1.5 text-muted-foreground">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: seg.color }} />
              <span>{seg.label}</span>
            </span>
            <span className="num text-foreground">
              {fmtTokensCompact(seg.value)}
              <span className="ml-1 text-[11px] text-muted-foreground">{fmtPct(seg.ratio)}</span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
