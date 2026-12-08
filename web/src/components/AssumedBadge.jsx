import { Info } from "lucide-react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

/** 「假定 / 估算」口径标记：Info 图标 + tooltip 说明算法，替代容易被忽略的小字括注。 */
export function AssumedBadge({ label, hint }) {
  return (
    <TooltipProvider delayDuration={180}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="inline-flex items-center gap-0.5 rounded px-0.5 text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={hint}
          >
            <Info className="h-3 w-3 shrink-0" aria-hidden />
            <span className="t-micro whitespace-nowrap">{label}</span>
          </button>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs leading-relaxed">{hint}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
