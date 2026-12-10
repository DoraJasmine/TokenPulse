"use strict";

const fs = require("node:fs");
const path = require("node:path");
const pricing = require("../src/pricing");
const identity = require("../src/model-identity");

const tables = [
  "KIMI", "DEEPSEEK", "GOOGLE", "ZHIPU", "QWEN", "MINIMAX",
  "VENDOR_EXTRA", "XAI", "CURSOR", "OPENAI", "CLAUDE",
];

const rows = tables.flatMap((name) => pricing[`${name}_PRICES`].map((row) => ({
  ...row,
  patterns: row.patterns.map((pattern) => {
    if (pattern.flags !== "i") throw new Error(`Unsupported price regex flags: ${pattern}`);
    return `(?i)${pattern.source}`;
  }),
})));
const source = fs.readFileSync(path.join(__dirname, "../src/pricing.js"), "utf8");
const holidayTable = source.match(/const CN_HOLIDAYS_2026 = new Set\(\[([^\]]+)\]/u);
if (!holidayTable) throw new Error("Missing peak pricing holiday table");
const holidays = Array.from(holidayTable[1].matchAll(/"(\d{4}-\d{2}-\d{2})"/gu), (match) => match[1]);
const displays = { ...identity.EXTRA_DISPLAY_NAMES, ...identity.QODER_DISPLAY_NAMES };
const output = [
  "{",
  `  "fallback": ${JSON.stringify(pricing.FALLBACK_PRICE)},`,
  '  "rows": [',
  rows.map((row) => `    ${JSON.stringify(row)}`).join(",\n"),
  "  ],",
  `  "displays": ${JSON.stringify(displays)},`,
  `  "pricingKeys": ${JSON.stringify(identity.PRICING_KEYS)},`,
  `  "holidays": ${JSON.stringify(holidays)}`,
  "}",
  "",
].join("\n");
const target = path.join(__dirname, "../crates/dm-core/data/prices.json");
if (process.argv.includes("--check")) {
  if (fs.readFileSync(target, "utf8").replaceAll("\r\n", "\n") !== output) {
    throw new Error("Run node scripts/rewrite-price-catalog.cjs to refresh the price catalog");
  }
} else {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, output);
}
