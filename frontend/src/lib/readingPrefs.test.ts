import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSearchHitTicks,
  computeQuestionHueIndex,
  DEFAULT_READING_PREFS,
  filterTocPrompts,
  normalizeReadingPrefs,
} from "./readingPrefs.ts";

test("normalizes out-of-range and invalid reading preferences safely", () => {
  const prefs = normalizeReadingPrefs({
    size: 99,
    leading: 0.2,
    code: 13.4,
    width: "giant",
    spacing: "loose",
    wrap: true,
    viewMode: "plain",
  });
  assert.equal(prefs.size, 20);
  assert.equal(prefs.leading, 1.4);
  assert.equal(prefs.code, 13.5);
  assert.equal(prefs.width, DEFAULT_READING_PREFS.width);
  assert.equal(prefs.spacing, "loose");
  assert.equal(prefs.wrap, true);
  assert.equal(prefs.viewMode, "plain");
});

test("filters TOC prompts using space-separated AND terms", () => {
  const prompts = [
    { id: 1, label: "优化会话详情页的大纲和布局" },
    { id: 2, label: "修复 Kimi 月度额度解析" },
    { id: 3, label: "把会话详情改成独立滚动大纲" },
  ];
  assert.deepEqual(
    filterTocPrompts(prompts, "会话 大纲").map((p) => p.id),
    [1, 3],
  );
  assert.equal(filterTocPrompts(prompts, "   ").length, 3);
  assert.equal(filterTocPrompts(prompts, "不存在 关键词").length, 0);
});

test("wraps question hue index across semantic palette slots", () => {
  assert.equal(computeQuestionHueIndex(0), 0);
  assert.equal(computeQuestionHueIndex(5), 5);
  assert.equal(computeQuestionHueIndex(6), 0);
  assert.equal(computeQuestionHueIndex(-1), 5);
});

test("buckets nearby search hit ticks without overlapping", () => {
  const ticks = buildSearchHitTicks([10, 10.2, 50, 99.8], 20);
  assert.equal(ticks.length, 3);
  assert.equal(ticks[0]?.count, 2);
  assert.equal(ticks[1]?.count, 1);
  assert.equal(ticks[2]?.count, 1);
  assert.equal(ticks[2]?.percent, 100);
});
