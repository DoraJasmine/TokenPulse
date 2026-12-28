import { useMemo, useState } from "react";
import { AnimatedCollapse } from "../AnimatedCollapse";
import { Button } from "../Button";
import { IconChevronDown, IconClose } from "../Icons";
import { SegmentedTabs } from "../SegmentedControl";
import { fmtDayClock } from "../../lib/format";
import { quotaPercent, type QuotaSample } from "../../lib/quota";
import type { ChangeEventRow } from "../../lib/quotaTrend";
import { dateLabel, DETAIL_CELL, LOG_MODES, RECORD_PAGE } from "./quotaShared";

/** Upper bound of rows rendered inside the scrollable side list (full history lives in the table). */
const RECENT_LIMIT = 60;

function DeltaTag({ row }: { row: ChangeEventRow }) {
  if (row.isReset) {
    return (
      <span className="rounded bg-success/15 px-1.5 py-0.5 text-[11px] font-medium text-success">
        窗口已重置
      </span>
    );
  }
  if (row.delta != null && row.delta > 0) {
    return (
      <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[11px] font-medium text-warning">
        +{quotaPercent(row.delta)}
      </span>
    );
  }
  if (row.delta != null && row.delta < 0) {
    return (
      <span className="rounded bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
        回调 {quotaPercent(row.delta)}
      </span>
    );
  }
  return <span className="text-[11px] text-muted-foreground">初始点</span>;
}

/** Compact newest-first change list for the side pane of the expanded trend card. */
export function QuotaRecentChanges({
  changeEvents,
  sampleCount,
  recordsOpen,
  onToggleRecords,
}: {
  changeEvents: readonly ChangeEventRow[];
  sampleCount: number;
  recordsOpen: boolean;
  onToggleRecords: () => void;
}) {
  const recent = useMemo(() => [...changeEvents].reverse().slice(0, RECENT_LIMIT), [changeEvents]);

  return (
    <section className="tp-qdetail-recent-wrap" aria-label="近期变化">
      <div className="flex h-6 items-center justify-between gap-2">
        <h3 className="flex items-baseline gap-1.5 text-[12px] font-semibold text-foreground">
          近期变化
          <span className="num text-[11px] font-normal text-muted-foreground">
            {changeEvents.length} 条
          </span>
        </h3>
        {sampleCount > 0 ? (
          <Button
            size="sm"
            onClick={onToggleRecords}
            aria-expanded={recordsOpen}
            aria-controls="quota-change-records"
            className="text-muted-foreground hover:text-foreground"
          >
            {recordsOpen ? "收起完整记录" : "完整记录"}
            <IconChevronDown
              size={12}
              className={`transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${recordsOpen ? "rotate-180" : ""}`}
            />
          </Button>
        ) : null}
      </div>

      {recent.length > 0 ? (
        <ol className="tp-qdetail-recent num mt-1.5 divide-y divide-border/45">
          {recent.map((row, idx) => {
            const t = Date.parse(row.sampledAt);
            return (
              <li
                key={`${row.sampledAt}:${idx}`}
                className="grid grid-cols-[minmax(0,1fr)_auto_52px] items-center gap-3 py-1.5 text-xs"
              >
                <time
                  dateTime={row.sampledAt}
                  title={dateLabel(row.sampledAt)}
                  className="truncate text-muted-foreground"
                >
                  {Number.isFinite(t) ? fmtDayClock(t) : "—"}
                </time>
                <DeltaTag row={row} />
                <span
                  className="text-right font-medium text-foreground"
                  aria-label={`剩余 ${quotaPercent(100 - row.usedPercent)}`}
                >
                  {quotaPercent(100 - row.usedPercent)}
                </span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="t-caption mt-2">所选时段内额度没有变化。</p>
      )}
    </section>
  );
}

/** Full-width change / raw-sample table, opened from the side pane's 「完整记录」 toggle. */
export function QuotaChangeRecordsDisclosure({
  samples,
  changeEvents,
  open,
  onClose,
}: {
  samples: readonly QuotaSample[];
  changeEvents: readonly ChangeEventRow[];
  open: boolean;
  onClose: () => void;
}) {
  const [logMode, setLogMode] = useState<(typeof LOG_MODES)[number]["value"]>("changes");
  const [limit, setLimit] = useState(RECORD_PAGE);

  const displayedEvents = useMemo(() => [...changeEvents].reverse(), [changeEvents]);
  const displayedRaw = useMemo(() => [...samples].reverse(), [samples]);

  const isVisible = open && samples.length > 0;
  const total = logMode === "changes" ? displayedEvents.length : displayedRaw.length;

  return (
    <AnimatedCollapse open={isVisible}>
      <section
        id="quota-change-records"
        className="mt-4 border-t border-border/50 pt-3"
        aria-label="完整额度变化记录"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-baseline gap-1.5 text-[12px] font-semibold text-foreground">
            完整记录
            <span className="num text-[11px] font-normal text-muted-foreground">
              {logMode === "changes" ? `${changeEvents.length} 条变化` : `${samples.length} 条原始采样`}
            </span>
          </h3>
          <div className="flex items-center gap-2">
            <SegmentedTabs
              ariaLabel="记录类型"
              value={logMode}
              onChange={(v) => {
                setLogMode(v);
                setLimit(RECORD_PAGE);
              }}
              options={LOG_MODES}
            />
            <Button size="md" onClick={onClose} aria-label="收起完整记录" title="收起完整记录">
              <IconClose size={12} />
            </Button>
          </div>
        </div>

        <div className="mt-2 overflow-x-auto">
          {logMode === "changes" ? (
            <table className="num w-full text-xs">
              <thead className="border-b border-border/60 text-muted-foreground">
                <tr>
                  <th scope="col" className={`${DETAIL_CELL} pl-0 font-medium`}>时间</th>
                  <th scope="col" className={`${DETAIL_CELL} text-right font-medium`}>已用变化</th>
                  <th scope="col" className={`${DETAIL_CELL} text-right font-medium`}>剩余比例</th>
                  <th scope="col" className={`${DETAIL_CELL} font-medium`}>变动幅度</th>
                  <th scope="col" className={`${DETAIL_CELL} font-medium`}>来源</th>
                  <th scope="col" className={`${DETAIL_CELL} pr-0 font-medium`}>重置时间</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/45">
                {displayedEvents.slice(0, limit).map((row, idx) => (
                  <tr key={`${row.sampledAt}:${idx}`} className="transition-colors hover:bg-foreground/[0.03]">
                    <td className={`${DETAIL_CELL} pl-0`}>
                      <time dateTime={row.sampledAt}>{dateLabel(row.sampledAt)}</time>
                    </td>
                    <td className={`${DETAIL_CELL} text-right`}>
                      {row.prevUsed != null ? (
                        <>
                          <span className="text-muted-foreground">{quotaPercent(row.prevUsed)}</span>
                          <span className="mx-1 text-muted-foreground">→</span>
                          <strong className="text-foreground">{quotaPercent(row.usedPercent)}</strong>
                        </>
                      ) : (
                        <strong className="text-foreground">{quotaPercent(row.usedPercent)}</strong>
                      )}
                    </td>
                    <td className={`${DETAIL_CELL} text-right font-medium text-foreground`}>
                      {quotaPercent(100 - row.usedPercent)}
                    </td>
                    <td className={DETAIL_CELL}>
                      <DeltaTag row={row} />
                    </td>
                    <td className={`${DETAIL_CELL} text-muted-foreground`}>{row.source}</td>
                    <td className={`${DETAIL_CELL} pr-0 text-muted-foreground`}>
                      {dateLabel(row.resetsAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table className="num w-full text-xs">
              <thead className="border-b border-border/60 text-muted-foreground">
                <tr>
                  <th scope="col" className={`${DETAIL_CELL} pl-0 font-medium`}>采样时间</th>
                  <th scope="col" className={`${DETAIL_CELL} text-right font-medium`}>已用比例</th>
                  <th scope="col" className={`${DETAIL_CELL} text-right font-medium`}>剩余比例</th>
                  <th scope="col" className={`${DETAIL_CELL} font-medium`}>来源</th>
                  <th scope="col" className={`${DETAIL_CELL} pr-0 font-medium`}>重置时间</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/45">
                {displayedRaw.slice(0, limit).map((row, idx) => (
                  <tr key={`${row.sampledAt}:${idx}`} className="transition-colors hover:bg-foreground/[0.03]">
                    <td className={`${DETAIL_CELL} pl-0`}>
                      <time dateTime={row.sampledAt}>{dateLabel(row.sampledAt)}</time>
                    </td>
                    <td className={`${DETAIL_CELL} text-right`}>{quotaPercent(row.usedPercent)}</td>
                    <td className={`${DETAIL_CELL} text-right font-medium text-foreground`}>
                      {quotaPercent(100 - row.usedPercent)}
                    </td>
                    <td className={`${DETAIL_CELL} text-muted-foreground`}>{row.source}</td>
                    <td className={`${DETAIL_CELL} pr-0 text-muted-foreground`}>
                      {dateLabel(row.resetsAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {total > limit ? (
          <div className="mt-2 flex items-center gap-2">
            <Button size="sm" onClick={() => setLimit((n) => n + RECORD_PAGE)}>
              加载更多记录
            </Button>
            <span className="t-caption num">
              已显示 {Math.min(limit, total)} / {total}
            </span>
          </div>
        ) : null}
      </section>
    </AnimatedCollapse>
  );
}
