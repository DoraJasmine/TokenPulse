import { fmtSpeedParts } from "@/format";

/** Renders tok/s with an explicit (=) or estimated (≈) prefix and a smaller muted unit label. */
export function SpeedValue({ speed, approx = true }) {
  const parts = fmtSpeedParts(speed, { approx });
  if (!parts) return "—";
  return (
    <span className="inline-flex items-baseline gap-0.5 whitespace-nowrap">
      <span>{`${parts.prefix}${parts.value}`}</span>
      <span className="text-[10px] font-normal text-muted-foreground">{parts.unit}</span>
    </span>
  );
}
