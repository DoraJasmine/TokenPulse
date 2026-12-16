import { Button } from "../Button";
import { quotaPercent, type CalibrationAction, type ProviderQuota, type QuotaSnapshot, type QuotaWindow } from "../../lib/quota";
import { dateLabel, durationLabel } from "./quotaShared";

type ActiveCalibration = QuotaSnapshot["activeCalibrations"][number];

export function QuotaCalibrationSection({
  provider,
  selectedWindow,
  isLocal,
  hasCapacity,
  active,
  liveWindow,
  current,
  locked,
  now,
  onCalibration,
}: {
  provider: ProviderQuota;
  selectedWindow: string;
  isLocal: boolean;
  hasCapacity: boolean;
  active?: ActiveCalibration;
  liveWindow?: QuotaWindow;
  current: boolean;
  locked: boolean;
  now: number;
  onCalibration: (action: CalibrationAction, provider: ProviderQuota, window: string) => void;
}) {
  return (
    <section
      className="flex flex-col gap-3 border-t border-border/50 pt-4 sm:flex-row sm:items-center sm:justify-between"
      aria-label="手动校准测算"
    >
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[13px] font-semibold text-foreground">手动校准测算</h3>
          {active ? (
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-primary num">
              <span className="h-1.5 w-1.5 rounded-full bg-primary" />
              进行中 · {durationLabel(active.startedAt, new Date(now).toISOString())}
            </span>
          ) : null}
        </div>
        <p className="t-caption">
          {!isLocal
            ? `正在查看对端（${provider.deviceLabel || provider.device}）只读快照；手动校准需在本机卡片或对端执行。`
            : active
              ? `起点 ${dateLabel(active.startedAt)} · 已用 ${quotaPercent(active.startUsedPercent)}${
                  liveWindow ? ` → ${quotaPercent(liveWindow.usedPercent)}` : ""
                }${
                  liveWindow
                    ? `（Δ ${liveWindow.usedPercent - active.startUsedPercent >= 0 ? "+" : ""}${quotaPercent(
                        liveWindow.usedPercent - active.startUsedPercent,
                      )}）`
                    : ""
                }`
              : "记录精确起点与终点结合区间 Token 校准容量（需持续 ≥5 分钟、消耗 ≥1% 且 ≥10K Token）。"}
        </p>
      </div>

      {isLocal && (hasCapacity || active) ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {active ? (
            <>
              <Button
                variant="primary"
                size="lg"
                disabled={locked || !current}
                onClick={() => onCalibration("end", provider, selectedWindow)}
              >
                结束并结算测算
              </Button>
              <Button
                variant="surface"
                size="lg"
                disabled={locked}
                onClick={() => onCalibration("cancel", provider, selectedWindow)}
              >
                取消测算
              </Button>
            </>
          ) : (
            <Button
              variant="primary"
              size="lg"
              disabled={locked || !current}
              onClick={() => onCalibration("start", provider, selectedWindow)}
            >
              设为测算起点
            </Button>
          )}
          {!current && <span className="t-micro">需先有最新实时额度</span>}
        </div>
      ) : null}
    </section>
  );
}
