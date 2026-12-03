/**
 * 自定义时间区间选择器的纯逻辑（无 React / DOM 依赖，便于 node 单测）。
 *
 * 草稿用字符串保存起止日期/时间：用户逐位键入时可以暂存「没打完」的值，
 * 只有完整合法时才提交，避免受控输入被改写后打断输入（参考 CC Switch 的做法）。
 * 区间语义与服务端一致：[from, to)，毫秒级，to 为不含上界。
 */

/** 年份下限：四位数以内的年份一律视为「还没打完」，同时挡掉 1905 这类误输入。 */
export const MIN_YEAR = 2000;

const pad2 = (n) => String(n).padStart(2, "0");

export function midnightOf(y, m, d) {
  return new Date(y, m, d, 0, 0, 0, 0).getTime();
}

export function startOfDayMs(ms) {
  const dt = new Date(ms);
  return midnightOf(dt.getFullYear(), dt.getMonth(), dt.getDate());
}

export function fmtDateStr(ms) {
  if (ms == null) return "";
  const dt = new Date(ms);
  return `${dt.getFullYear()}/${pad2(dt.getMonth() + 1)}/${pad2(dt.getDate())}`;
}

export function fmtTimeStr(ms) {
  if (ms == null) return "";
  const dt = new Date(ms);
  return `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
}

/** "YYYY/MM/DD" 或 "YYYY-MM-DD"；年份须为 4 位且 >= MIN_YEAR，且是真实存在的日期。 */
export function parseDateStr(str) {
  const m = String(str ?? "")
    .trim()
    .match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  if (y < MIN_YEAR || mo < 0 || mo > 11 || d < 1 || d > 31) return null;
  const check = new Date(y, mo, d);
  if (check.getFullYear() !== y || check.getMonth() !== mo || check.getDate() !== d) return null;
  return { y, m: mo, d };
}

/** "HH:MM"（0-23 / 0-59）。 */
export function parseTimeStr(str) {
  const m = String(str ?? "")
    .trim()
    .match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return { h, min };
}

/**
 * 草稿 → 精确区间。
 * - 起点：日期必填；时间留空按 00:00，填了但不合法算「没打完」。
 * - 终点：日期必填；时间留空按 23:59，覆盖到该分钟末尾（to = 下一分钟起点，不含）。
 * - liveEnd：终点 = 当前时刻。
 * - 终点不允许落在未来，超出时静默收敛到当前时刻；起点在未来则报错。
 */
export function resolveDraft(draft, nowMs = Date.now()) {
  const fd = parseDateStr(draft.fromDate);
  if (!fd) return { ok: false, reason: "incomplete" };
  let fromTime = { h: 0, min: 0 };
  if (String(draft.fromTime ?? "").trim() !== "") {
    fromTime = parseTimeStr(draft.fromTime);
    if (!fromTime) return { ok: false, reason: "incomplete" };
  }
  const from = new Date(fd.y, fd.m, fd.d, fromTime.h, fromTime.min, 0, 0).getTime();

  let to;
  if (draft.liveEnd) {
    to = nowMs + 1;
  } else {
    const td = parseDateStr(draft.toDate);
    if (!td) return { ok: false, reason: "incomplete" };
    let toTime = { h: 23, min: 59 };
    if (String(draft.toTime ?? "").trim() !== "") {
      toTime = parseTimeStr(draft.toTime);
      if (!toTime) return { ok: false, reason: "incomplete" };
    }
    to = new Date(td.y, td.m, td.d, toTime.h, toTime.min, 59, 999).getTime() + 1;
    if (to > nowMs + 1) to = nowMs + 1;
  }

  if (from > nowMs) return { ok: false, reason: "future" };
  if (from >= to) return { ok: false, reason: "order" };
  return { ok: true, from, to };
}

/** 由已保存的区间（或预设）生成初始草稿。 */
export function draftFromBounds({ from, to, liveEnd = false }, nowMs = Date.now()) {
  const endMs = liveEnd ? nowMs : Math.max(from, (to || nowMs + 1) - 1);
  return {
    fromDate: fmtDateStr(from),
    fromTime: fmtTimeStr(from),
    toDate: fmtDateStr(endMs),
    toTime: fmtTimeStr(endMs),
    liveEnd: Boolean(liveEnd),
  };
}

/**
 * 点日历某一天后的草稿转换（选整天：开始 00:00，结束 23:59）。
 * state = { draft, activeField: "from"|"to", edited }
 *  - 勾选「跟随当前」时日历只控制起点。
 *  - 还没改过日期时，点起点日视为只看这一天（终点跟到当天 23:59）。
 *  - 点起点后自动切到终点；终点早于起点时，视为重选一天。
 */
export function pickDay(state, dayMs) {
  const { draft, activeField, edited } = state;
  const day = fmtDateStr(dayMs);
  const next = { ...draft };

  if (draft.liveEnd) {
    next.fromDate = day;
    return { draft: next, activeField, edited: true };
  }

  const fromDay = parseDateStr(draft.fromDate);
  const toDay = parseDateStr(draft.toDate);
  const fromDayMs = fromDay ? midnightOf(fromDay.y, fromDay.m, fromDay.d) : null;
  const toDayMs = toDay ? midnightOf(toDay.y, toDay.m, toDay.d) : null;

  if (activeField === "from") {
    next.fromDate = day;
    next.fromTime = "00:00";
    if (!edited || (fromDayMs != null && fromDayMs === toDayMs) || toDayMs == null || dayMs > toDayMs) {
      next.toDate = day;
      next.toTime = "23:59";
    }
    return { draft: next, activeField: "to", edited: true };
  }

  // 编辑终点
  if (fromDayMs != null && dayMs < fromDayMs) {
    next.fromDate = day;
    next.fromTime = "00:00";
    next.toDate = day;
    next.toTime = "23:59";
    return { draft: next, activeField: "to", edited: true };
  }
  next.toDate = day;
  next.toTime = "23:59";
  return { draft: next, activeField: "to", edited: true };
}

/** 月历格（周日起，补齐整周）。 */
export function buildMonthGrid(year, month) {
  const firstDow = new Date(year, month, 1).getDay();
  const days = new Date(year, month + 1, 0).getDate();
  const total = Math.ceil((firstDow + days) / 7) * 7;
  const cells = [];
  for (let i = 0; i < total; i++) {
    const dt = new Date(year, month, 1 - firstDow + i);
    cells.push({
      y: dt.getFullYear(),
      m: dt.getMonth(),
      d: dt.getDate(),
      ms: midnightOf(dt.getFullYear(), dt.getMonth(), dt.getDate()),
      inMonth: dt.getMonth() === month,
    });
  }
  return cells;
}
