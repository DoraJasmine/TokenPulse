import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { buildSearchHitTicks, computeQuestionHueIndex } from "../../lib/readingPrefs";

export interface PositionRailMarker {
  key: number;
  promptIndex: number;
  percent: number;
  label: string;
  timeText: string;
}

interface SessionPositionRailProps {
  currentPercent: number;
  markers: readonly PositionRailMarker[];
  activeKey: number | null;
  searchHitPercents: readonly number[];
  activeSearchPercent: number | null;
  onJumpPercent: (percent: number) => void;
  onSelectMarker: (key: number) => void;
}

const HIT_TICK_PX = 3;
const clampPct = (v: number) => Math.max(0, Math.min(100, v));

export function SessionPositionRail({
  currentPercent,
  markers,
  activeKey,
  searchHitPercents,
  activeSearchPercent,
  onJumpPercent,
  onSelectMarker,
}: SessionPositionRailProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const pointerIdRef = useRef<number | null>(null);
  const [trackHeight, setTrackHeight] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [dragPct, setDragPct] = useState(0);
  const [hovered, setHovered] = useState<PositionRailMarker | null>(null);

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return undefined;
    const sync = () => setTrackHeight(track.clientHeight);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(track);
    return () => observer.disconnect();
  }, []);

  const hitTicks = useMemo(
    () =>
      trackHeight > 0 && searchHitPercents.length > 0
        ? buildSearchHitTicks(searchHitPercents, trackHeight / HIT_TICK_PX)
        : [],
    [searchHitPercents, trackHeight],
  );

  const percentFromClientY = useCallback((clientY: number) => {
    const track = trackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    if (rect.height <= 0) return 0;
    return clampPct(((clientY - rect.top) / rect.height) * 100);
  }, []);

  const handlePointerDown = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      pointerIdRef.current = e.pointerId;
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(true);
      setDragPct(percentFromClientY(e.clientY));
    },
    [percentFromClientY],
  );

  const handlePointerMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (pointerIdRef.current !== e.pointerId) return;
      setDragPct(percentFromClientY(e.clientY));
    },
    [percentFromClientY],
  );

  const handlePointerEnd = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (pointerIdRef.current !== e.pointerId) return;
      pointerIdRef.current = null;
      const finalPct = percentFromClientY(e.clientY);
      setDragging(false);
      onJumpPercent(finalPct);
    },
    [onJumpPercent, percentFromClientY],
  );

  const handlePointerCancel = useCallback((e: PointerEvent<HTMLDivElement>) => {
    if (pointerIdRef.current !== e.pointerId) return;
    pointerIdRef.current = null;
    setDragging(false);
  }, []);

  const displayPct = clampPct(dragging ? dragPct : currentPercent);

  return (
    <div
      className="pointer-events-auto absolute right-2 top-11 bottom-5 z-10 flex w-3.5 items-stretch select-none"
      aria-label="会话位置缩略轨"
    >
      <div
        ref={trackRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerCancel}
        title="点击或拖动跳到会话对应位置"
        className={`group relative mx-auto h-full w-2 cursor-pointer rounded-full border border-border/50 bg-[hsl(var(--well-sub))] transition-colors hover:bg-accent/70 ${
          dragging ? "bg-accent/80" : ""
        }`}
      >
        <div
          className="pointer-events-none absolute inset-x-0 top-0 rounded-full bg-primary/20"
          style={{ height: `${displayPct}%` }}
        />

        <div
          className={`pointer-events-none absolute left-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary shadow-sm transition-shadow ${
            dragging ? "ring-2 ring-primary/45" : "group-hover:ring-2 group-hover:ring-primary/30"
          }`}
          style={{ top: `${displayPct}%` }}
        />

        {hitTicks.map((tick) => (
          <div
            key={tick.percent}
            aria-hidden="true"
            className="pointer-events-none absolute right-full mr-0.5 h-0.5 w-2 -translate-y-1/2 rounded-full bg-warning"
            style={{ top: `${tick.percent}%`, opacity: Math.min(1, 0.55 + tick.count * 0.12) }}
          />
        ))}
        {activeSearchPercent != null ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute right-full mr-0.5 h-1 w-3 -translate-y-1/2 rounded-full bg-primary"
            style={{ top: `${clampPct(activeSearchPercent)}%` }}
          />
        ) : null}

        {markers.map((marker) => {
          const hue = computeQuestionHueIndex(marker.promptIndex - 1);
          const isActive = marker.key === activeKey;
          return (
            <button
              key={marker.key}
              type="button"
              aria-label={`#${marker.promptIndex} ${marker.label}`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onSelectMarker(marker.key);
              }}
              onMouseEnter={() => setHovered(marker)}
              onMouseLeave={() => setHovered(null)}
              onFocus={() => setHovered(marker)}
              onBlur={() => setHovered(null)}
              data-q-hue={hue}
              className={`tp-q-swatch absolute left-1/2 z-10 h-1 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 ${
                isActive ? "opacity-100 ring-1 ring-foreground/45" : "opacity-55 hover:opacity-100"
              }`}
              style={{ top: `${clampPct(marker.percent)}%` }}
            />
          );
        })}

        {hovered && !dragging ? (
          <div
            className="pointer-events-none absolute right-full mr-3 w-56 max-w-[60vw] -translate-y-1/2 rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-[var(--shadow-panel)]"
            style={{ top: `${clampPct(hovered.percent)}%` }}
          >
            <div className="flex items-center gap-1.5">
              <span className="num shrink-0 font-mono text-[10px] font-semibold text-primary">
                #{hovered.promptIndex}
              </span>
              <span className="truncate font-medium text-foreground">{hovered.label}</span>
            </div>
            {hovered.timeText ? (
              <div className="num mt-0.5 text-[10px] text-muted-foreground">{hovered.timeText}</div>
            ) : null}
          </div>
        ) : null}

        {dragging ? (
          <div
            className="num pointer-events-none absolute right-full mr-2.5 -translate-y-1/2 whitespace-nowrap rounded-md border border-border bg-popover px-2 py-0.5 font-mono text-[10px] font-medium text-popover-foreground shadow-[var(--shadow-panel)]"
            style={{ top: `${displayPct}%` }}
          >
            {Math.round(displayPct)}%
          </div>
        ) : null}
      </div>
    </div>
  );
}
