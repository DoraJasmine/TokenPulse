const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const load = () => import("../web/src/components/usage/range-draft.mjs");

// time-range.js 没有 import，直接以 data: URL 当 ESM 加载（包是 commonjs，.js 不能直接 import）。
const loadTimeRange = () => {
  const src = fs.readFileSync(path.join(__dirname, "../web/src/lib/time-range.js"), "utf8");
  return import(`data:text/javascript;base64,${Buffer.from(src).toString("base64")}`);
};

const at = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();

describe("range-draft: parsing", () => {
  it("accepts / and - dates, rejects impossible days and unfinished years", async () => {
    const { parseDateStr } = await load();
    assert.deepEqual(parseDateStr("2026/11/23"), { y: 2026, m: 10, d: 23 });
    assert.deepEqual(parseDateStr("2026-1-5"), { y: 2026, m: 0, d: 5 });
    assert.equal(parseDateStr("2026/02/30"), null);
    assert.equal(parseDateStr("2026/13/01"), null);
    assert.equal(parseDateStr("0002/11/18"), null); // 年份没打完
    assert.equal(parseDateStr("1905/01/01"), null); // 低于 MIN_YEAR
    assert.equal(parseDateStr("202/11/18"), null);
    assert.equal(parseDateStr(""), null);
  });

  it("parses HH:MM strictly", async () => {
    const { parseTimeStr } = await load();
    assert.deepEqual(parseTimeStr("09:05"), { h: 9, min: 5 });
    assert.deepEqual(parseTimeStr("9:05"), { h: 9, min: 5 });
    assert.equal(parseTimeStr("24:00"), null);
    assert.equal(parseTimeStr("12:60"), null);
    assert.equal(parseTimeStr("12:6"), null);
  });
});

describe("range-draft: resolveDraft", () => {
  const now = at(2026, 11, 29, 17, 0);

  it("resolves a closed window to minute precision with an exclusive upper bound", async () => {
    const { resolveDraft } = await load();
    const r = resolveDraft({ fromDate: "2026/11/23", fromTime: "00:00", toDate: "2026/11/25", toTime: "16:00", liveEnd: false }, now);
    assert.equal(r.ok, true);
    assert.equal(r.from, at(2026, 11, 23, 0, 0));
    assert.equal(r.to, at(2026, 11, 25, 16, 1)); // 含 16:00 这一分钟 → 上界为 16:01
  });

  it("blank times default to whole days (00:00 → 23:59)", async () => {
    const { resolveDraft } = await load();
    const r = resolveDraft({ fromDate: "2026/11/23", fromTime: "", toDate: "2026/11/23", toTime: "", liveEnd: false }, now);
    assert.equal(r.from, at(2026, 11, 23, 0, 0));
    assert.equal(r.to, at(2026, 11, 24, 0, 0));
  });

  it("liveEnd follows now and ignores the end fields", async () => {
    const { resolveDraft } = await load();
    const r = resolveDraft({ fromDate: "2026/11/23", fromTime: "08:00", toDate: "garbage", toTime: "", liveEnd: true }, now);
    assert.equal(r.ok, true);
    assert.equal(r.to, now + 1);
  });

  it("clamps a future end to now, rejects a future start and inverted ranges", async () => {
    const { resolveDraft } = await load();
    const clamped = resolveDraft({ fromDate: "2026/11/29", fromTime: "00:00", toDate: "2026/11/29", toTime: "23:59", liveEnd: false }, now);
    assert.equal(clamped.to, now + 1);
    const future = resolveDraft({ fromDate: "2026/12/05", fromTime: "00:00", toDate: "2026/12/06", toTime: "", liveEnd: false }, now);
    assert.deepEqual(future, { ok: false, reason: "future" });
    const order = resolveDraft({ fromDate: "2026/11/25", fromTime: "10:00", toDate: "2026/11/25", toTime: "09:00", liveEnd: false }, now);
    assert.deepEqual(order, { ok: false, reason: "order" });
  });

  it("incomplete input (unfinished year / bad time) is not committable", async () => {
    const { resolveDraft } = await load();
    assert.equal(resolveDraft({ fromDate: "0002/11/18", fromTime: "", toDate: "2026/11/18", toTime: "", liveEnd: false }, now).reason, "incomplete");
    assert.equal(resolveDraft({ fromDate: "2026/11/18", fromTime: "9:", toDate: "2026/11/18", toTime: "", liveEnd: false }, now).reason, "incomplete");
    assert.equal(resolveDraft({ fromDate: "2026/11/18", fromTime: "", toDate: "2026/11/1", toTime: "99:00", liveEnd: false }, now).reason, "incomplete");
  });

  it("round-trips through draftFromBounds", async () => {
    const { resolveDraft, draftFromBounds } = await load();
    const from = at(2026, 11, 23, 0, 0);
    const to = at(2026, 11, 29, 15, 52);
    const draft = draftFromBounds({ from, to, liveEnd: false }, now);
    assert.equal(draft.toDate, "2026/11/29");
    assert.equal(draft.toTime, "15:51"); // to 不含，显示末尾分钟
    const r = resolveDraft(draft, now);
    assert.equal(r.from, from);
    assert.equal(r.to, to);
  });
});

describe("range-draft: calendar picking", () => {
  const base = { fromDate: "2026/11/20", fromTime: "00:00", toDate: "2026/11/27", toTime: "23:59", liveEnd: false };

  it("first pick on an unedited draft means 'just this day' and advances to the end field", async () => {
    const { pickDay } = await load();
    const s = pickDay({ draft: base, activeField: "from", edited: false }, at(2026, 11, 25));
    assert.equal(s.draft.fromDate, "2026/11/25");
    assert.equal(s.draft.toDate, "2026/11/25");
    assert.equal(s.draft.toTime, "23:59");
    assert.equal(s.activeField, "to");
    assert.equal(s.edited, true);
  });

  it("after editing, picking a start keeps the end unless the start passes it", async () => {
    const { pickDay } = await load();
    const keep = pickDay({ draft: base, activeField: "from", edited: true }, at(2026, 11, 22));
    assert.equal(keep.draft.fromDate, "2026/11/22");
    assert.equal(keep.draft.toDate, "2026/11/27");
    const past = pickDay({ draft: base, activeField: "from", edited: true }, at(2026, 11, 28));
    assert.equal(past.draft.fromDate, "2026/11/28");
    assert.equal(past.draft.toDate, "2026/11/28");
  });

  it("picking an end before the start restarts the range from that day", async () => {
    const { pickDay } = await load();
    const s = pickDay({ draft: base, activeField: "to", edited: true }, at(2026, 11, 10));
    assert.equal(s.draft.fromDate, "2026/11/10");
    assert.equal(s.draft.toDate, "2026/11/10");
    const ok = pickDay({ draft: base, activeField: "to", edited: true }, at(2026, 11, 24));
    assert.equal(ok.draft.fromDate, "2026/11/20");
    assert.equal(ok.draft.toDate, "2026/11/24");
    assert.equal(ok.draft.toTime, "23:59");
  });

  it("with liveEnd the calendar only moves the start and keeps its time", async () => {
    const { pickDay } = await load();
    const s = pickDay(
      { draft: { ...base, fromTime: "08:30", liveEnd: true }, activeField: "to", edited: true },
      at(2026, 11, 22)
    );
    assert.equal(s.draft.fromDate, "2026/11/22");
    assert.equal(s.draft.fromTime, "08:30");
    assert.equal(s.draft.liveEnd, true);
  });

  it("builds whole-week month grids that start on Sunday", async () => {
    const { buildMonthGrid } = await load();
    const cells = buildMonthGrid(2026, 10); // 2026-11
    assert.equal(cells.length % 7, 0);
    assert.equal(new Date(cells[0].ms).getDay(), 0);
    assert.equal(cells.filter((c) => c.inMonth).length, 30);
  });
});

describe("time-range: 14d preset and custom bounds", () => {
  it("normalizes 14d/custom and sizes the chart window", async () => {
    const { normalizeRange, chartDaysForRange, presetRangeOr } = await loadTimeRange();
    assert.equal(normalizeRange("14d"), "14d");
    assert.equal(normalizeRange("custom"), "custom");
    assert.equal(normalizeRange("bogus", "7d"), "7d");
    assert.equal(chartDaysForRange("14d"), 14);
    assert.equal(presetRangeOr("custom", "30d"), "30d");
    assert.equal(presetRangeOr("14d", "30d"), "14d");
    const from = at(2026, 11, 23);
    const to = at(2026, 11, 29, 15, 52);
    assert.equal(chartDaysForRange("custom", { from, to }), 7);
  });

  it("rangeBounds covers presets, custom windows, live end and day intersection", async () => {
    const { rangeBounds, fmtCustomRangeLabel } = await loadTimeRange();
    const now = at(2026, 11, 29, 17, 0);
    assert.equal(rangeBounds("14d", now).from, at(2026, 11, 16));
    const from = at(2026, 11, 23);
    const to = at(2026, 11, 29, 15, 52);
    const closed = rangeBounds("custom", now, null, { from, to, liveEnd: false });
    assert.deepEqual(closed, { from, to });
    assert.equal(rangeBounds("custom", now, null, { from, to, liveEnd: true }).to, now + 1);
    const day = rangeBounds("custom", now, "2026-11-29", { from, to, liveEnd: false });
    assert.deepEqual(day, { from: at(2026, 11, 29), to });
    assert.equal(fmtCustomRangeLabel(from, to), "11/23 00:00 – 11/29 15:51");
  });
});
