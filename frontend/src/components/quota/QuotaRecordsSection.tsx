import { useMemo, useState } from "react";
import { Button } from "../Button";
import { IconChevronDown, IconChevronRight } from "../Icons";
import { SegmentedTabs } from "../SegmentedControl";
import { quotaPercent, type QuotaSample } from "../../lib/quota";
import type { ChangeEventRow } from "../../lib/quotaTrend";
import { dateLabel, DETAIL_CELL, LOG_MODES, RECORD_PAGE } from "./quotaShared";

export function QuotaChangeRecordsDisclosure({
  samples,
  changeEvents,
}: {
  samples: readonly QuotaSample[];
  changeEvents: readonly ChangeEventRow[];
}) {
  const [logMode, setLogMode] = useState<(typeof LOG_MODES)[number]["value"]>("changes");
  const [limit, setLimit] = useState(RECORD_PAGE);
  const [open, setOpen] = useState(false);

  const displayedEvents = useMemo(() => [...changeEvents].reverse(), [changeEvents]);
  const displayedRaw = useMemo(() => [...samples].reverse(), [samples]);

  if (samples.length === 0) return null;

  return (
    <section className="border-t border-border/50 pt-3" aria-label="额度变化记录">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12.5px] font-semibold text-foreground hover:text-primary"
        >
          {open ? (
            <IconChevronDown size={14} className="shrink-0 text-muted-foreground" />
          ) : (
            <IconChevronRight size={14} className="shrink-0 text-muted-foreground" />
          )}
          <span>额度变化记录</span>
          <span className="font-normal text-muted-foreground num">
            （{logMode === "changes" ? `${changeEvents.length} 条变化` : `${samples.length} 条原始采样`}）
          </span>
        </button>
        {open ? (
          <SegmentedTabs
            value={logMode}
            onChange={(v) => {
              setLogMode(v);
              setLimit(RECORD_PAGE);
            }}
            options={LOG_MODES}
          />
        ) : (
          <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
            展开查看
          </Button>
        )}
      </div>

      {open ? (
        <div className="mt-3 space-y-2.5">
          {logMode === "changes" ? (
            <div className="overflow-x-auto">
              <table className="w-full text-xs num">
                <thead className="border-b border-border/60 text-muted-foreground">
                  <tr>
                    <th scope="col" className={`${DETAIL_CELL} pl-0 font-medium`}>时间</th>
                    <th scope="col" className={`${DETAIL_CELL} font-medium`}>已用变化</th>
                    <th scope="col" className={`${DETAIL_CELL} font-medium`}>剩余比例</th>
                    <th scope="col" className={`${DETAIL_CELL} font-medium`}>变动幅度</th>
                    <th scope="col" className={`${DETAIL_CELL} font-medium`}>来源</th>
                    <th scope="col" className={`${DETAIL_CELL} pr-0 font-medium`}>重置时间</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/45">
                  {displayedEvents.slice(0, limit).map((row, idx) => (
                    <tr key={`${row.sampledAt}:${idx}`} className="hover:bg-secondary/20">
                      <td className={`${DETAIL_CELL} pl-0`}>
                        <time dateTime={row.sampledAt}>{dateLabel(row.sampledAt)}</time>
                      </td>
                      <td className={DETAIL_CELL}>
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
                      <td className={DETAIL_CELL}>{quotaPercent(100 - row.usedPercent)}</td>
                      <td className={DETAIL_CELL}>
                        {row.isReset ? (
                          <span className="rounded bg-success/15 px-1.5 py-0.5 text-[11px] font-medium text-success">
                            窗口已重置
                          </span>
                        ) : row.delta != null && row.delta > 0 ? (
                          <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[11px] font-medium text-warning">
                            +{quotaPercent(row.delta)}
                          </span>
                        ) : row.delta != null && row.delta < 0 ? (
                          <span className="rounded bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                            回调 {quotaPercent(row.delta)}
                          </span>
                        ) : (
                          <span className="text-muted-foreground">初始点</span>
                        )}
                      </td>
                      <td className={`${DETAIL_CELL} text-muted-foreground`}>{row.source}</td>
                      <td className={`${DETAIL_CELL} pr-0 text-muted-foreground`}>
                        {dateLabel(row.resetsAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs num">
                <thead className="border-b border-border/60 text-muted-foreground">
                  <tr>
                    <th scope="col" className={`${DETAIL_CELL} pl-0 font-medium`}>采样时间</th>
                    <th scope="col" className={`${DETAIL_CELL} font-medium`}>已用比例</th>
                    <th scope="col" className={`${DETAIL_CELL} font-medium`}>剩余比例</th>
                    <th scope="col" className={`${DETAIL_CELL} font-medium`}>来源</th>
                    <th scope="col" className={`${DETAIL_CELL} pr-0 font-medium`}>重置时间</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/45">
                  {displayedRaw.slice(0, limit).map((row, idx) => (
                    <tr key={`${row.sampledAt}:${idx}`} className="hover:bg-secondary/20">
                      <td className={`${DETAIL_CELL} pl-0`}>
                        <time dateTime={row.sampledAt}>{dateLabel(row.sampledAt)}</time>
                      </td>
                      <td className={DETAIL_CELL}>{quotaPercent(row.usedPercent)}</td>
                      <td className={DETAIL_CELL}>{quotaPercent(100 - row.usedPercent)}</td>
                      <td className={`${DETAIL_CELL} text-muted-foreground`}>{row.source}</td>
                      <td className={`${DETAIL_CELL} pr-0 text-muted-foreground`}>
                        {dateLabel(row.resetsAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {(logMode === "changes" ? displayedEvents.length : displayedRaw.length) > limit ? (
            <Button variant="ghost" size="sm" onClick={() => setLimit((n) => n + RECORD_PAGE)}>
              加载更多记录
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
