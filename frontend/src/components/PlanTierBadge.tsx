import { formatCompactPlanLabel } from "../lib/quotaPresentation";

export function resolvePlanBadgeStyle(
  tool: string,
  planType: string,
): { label: string; toneClass: string } {
  const raw = planType.trim();
  const lower = raw.toLowerCase();

  if (tool === "antigravity") {
    if (lower.includes("ultra") && lower.includes("5x")) {
      return { label: raw, toneClass: "plan-tier-ultra-5x" };
    }
    if (lower.includes("ultra")) {
      return { label: raw, toneClass: "plan-tier-ultra" };
    }
    if (lower.includes("trial")) {
      return { label: raw, toneClass: "plan-tier-trial" };
    }
    if (lower.includes("pro")) {
      return { label: raw, toneClass: "plan-tier-pro" };
    }
    if (lower.includes("enterprise") || lower.includes("workspace")) {
      return { label: raw, toneClass: "plan-tier-enterprise" };
    }
    return { label: raw, toneClass: "plan-tier-neutral" };
  }

  if (tool === "kimi-code") {
    if (
      lower.includes("vivace") ||
      lower.includes("presto") ||
      lower.includes("max") ||
      lower.includes("ultra")
    ) {
      return { label: raw, toneClass: "plan-tier-ultra" };
    }
    if (lower.includes("allegro") || lower === "pro") {
      return { label: raw, toneClass: "plan-tier-pro" };
    }
    if (lower.includes("allegretto")) {
      return { label: raw, toneClass: "plan-tier-allegretto" };
    }
    if (lower.includes("moderato") || lower === "plus") {
      return { label: raw, toneClass: "plan-tier-enterprise" };
    }
    if (lower.includes("andante")) {
      return { label: raw, toneClass: "plan-tier-trial" };
    }
    return { label: raw, toneClass: "plan-tier-neutral" };
  }

  // Codex (OpenAI) and general fallback
  if (lower.includes("enterprise")) {
    return { label: raw, toneClass: "plan-tier-ultra" };
  }
  if (lower.includes("20x") || lower.includes("ultra")) {
    return { label: raw, toneClass: "plan-tier-ultra-max" };
  }
  if (lower.includes("pro")) {
    return { label: raw, toneClass: "plan-tier-pro" };
  }
  if (lower.includes("team") || lower.includes("edu")) {
    return { label: raw, toneClass: "plan-tier-enterprise" };
  }
  if (lower.includes("plus")) {
    return { label: raw, toneClass: "plan-tier-plus" };
  }
  if (lower === "go") {
    return { label: raw, toneClass: "plan-tier-trial" };
  }
  return { label: raw, toneClass: "plan-tier-neutral" };
}

export function PlanTierBadge({
  tool,
  planType,
  compact = false,
  responsiveCompact = false,
}: {
  tool: string;
  planType?: string | null;
  compact?: boolean;
  responsiveCompact?: boolean;
}) {
  if (!planType || !planType.trim()) return null;
  const { label } = resolvePlanBadgeStyle(tool, planType);
  const shortLabel = formatCompactPlanLabel(label);

  if (responsiveCompact && shortLabel !== label) {
    return (
      <span
        title={`套餐：${label}`}
        className="inline-flex h-[18px] max-w-[140px] shrink-0 items-center truncate rounded bg-foreground/[0.06] px-1.5 text-[10.5px] font-medium leading-none text-muted-foreground"
      >
        <span className="truncate [@container_acard_(max-width:480px)]:hidden">{label}</span>
        <span className="hidden [@container_acard_(max-width:480px)]:inline">{shortLabel}</span>
      </span>
    );
  }

  return (
    <span
      title={`套餐：${label}`}
      className={`inline-flex h-[18px] items-center rounded bg-foreground/[0.06] px-1.5 text-[10.5px] font-medium leading-none text-muted-foreground ${
        compact ? "min-w-0 max-w-full truncate" : "shrink-0"
      }`}
    >
      <span className={compact ? "truncate" : undefined}>{compact ? shortLabel : label}</span>
    </span>
  );
}
