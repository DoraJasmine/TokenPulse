"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { matchPrice, costForUsage, listPrices } = require("../src/pricing");
const { DEFAULTS, toDisplay } = require("../src/settings");

describe("pricing", () => {
  it("defaults to CNY display and converts the internal CNY amount exactly once", () => {
    assert.equal(DEFAULTS.currency, "CNY");
    assert.equal(toDisplay(1, { currency: "CNY", fxRate: 7.2 }), 1);
    assert.equal(toDisplay(7.2, { currency: "USD", fxRate: 7.2 }), 1);
  });

  it("matches kimi-k3", () => {
    const p = matchPrice("opencode-go/kimi-k3", { fxRate: 7.2 });
    assert.equal(p.id, "kimi-k3");
    assert.equal(p.input, 20.0);
    assert.equal(p.estimated, false);
  });

  it("prices K3.1 Pro at its official published rates", () => {
    for (const name of ["kimi-k3.1-pro", "kimi-k3.1", "k3.1-pro", "k3-1-pro"]) {
      const p = matchPrice(name, { fxRate: 7.2 });
      assert.equal(p.id, "kimi-k3.1-pro", name);
      assert.equal(p.input, 13.0, name);
      assert.equal(p.output, 68.0, name);
      assert.equal(p.cacheHit, 1.3, name);
      assert.equal(p.cacheWrite, 13.0, name);
      assert.equal(p.estimated, false, name);
    }
  });

  it("uses exact TTL cache-write rates when known and the simple average otherwise", () => {
    const typed = costForUsage("kimi-k3.1-pro", {
      inputCacheCreation: 1_000_000,
      inputCacheCreationShort: 250_000,
      inputCacheCreationLong: 750_000,
    }, { skipSettings: true });
    assert.ok(Math.abs(typed.total - (0.25 * 13 + 0.75 * 26)) < 1e-9);
    assert.equal(typed.estimated, false);

    const untyped = costForUsage("kimi-k3.1-pro", { inputCacheCreation: 1_000_000 }, { skipSettings: true });
    assert.ok(Math.abs(untyped.total - 19.5) < 1e-9);
    assert.equal(untyped.estimated, true);

    const singleTier = costForUsage("kimi-k2.7-code", { inputCacheCreation: 1_000_000 }, { skipSettings: true });
    assert.equal(singleTier.total, 6.5);
    assert.equal(singleTier.estimated, false);

    const prices = listPrices({ fxRate: 7.2 });
    const k31 = prices.find((p) => p.id === "kimi-k3.1-pro");
    assert.equal(k31.cacheWriteLong, 26);
    assert.equal(k31.cacheWritePeriod, "5min");
    assert.equal(k31.cacheWriteLongPeriod, "1h");
    const gpt = prices.find((p) => p.id === "gpt-6-sol");
    assert.equal(gpt.cacheWriteLong, 5 * 7.2);
    assert.equal(gpt.cacheWritePeriod, "30m");
    assert.equal(gpt.cacheWriteLongPeriod, "12h");
  });

  it("matches k2.7 code highspeed at its own official rates", () => {
    const p = matchPrice("kimi-k2.7-code-highspeed", { fxRate: 7.2 });
    assert.equal(p.id, "kimi-k2.7-code-highspeed");
    assert.equal(p.cacheHit, 2.6);
    assert.equal(p.input, 13.0);
    assert.equal(p.output, 54.0);
    assert.equal(p.estimated, false);
  });

  it("matches k3.1 pro highspeed at its own official rates", () => {
    const p = matchPrice("kimi-k3.1-pro-highspeed", { fxRate: 7.2 });
    assert.equal(p.id, "kimi-k3.1-pro-highspeed");
    assert.equal(p.input, 26.0);
    assert.equal(p.output, 136.0);
    assert.equal(p.cacheHit, 1.3);
    assert.equal(p.cacheWrite, 26.0);
    assert.equal(p.estimated, false);
  });

  it("matches k2.7 code", () => {
    const p = matchPrice("workbuddy/kimi-k2.7-code", { fxRate: 7.2 });
    assert.equal(p.id, "kimi-k2.7-code");
    assert.equal(p.cacheHit, 1.3);
  });

  it("does not present the input-rate billing fallback as an official cache-write price", () => {
    const prices = listPrices({ fxRate: 7.2 });
    for (const id of ["kimi-k2.7-code-highspeed", "kimi-k2.7-code", "kimi-k2.6", "deepseek-flash", "deepseek-v4-pro", "gemini-3.1-pro", "gemini-3.8-flash", "gemini-3-flash", "minimax-m3", "gpt-5", "codex-auto-review"]) {
      assert.equal(prices.find((p) => p.id === id).cacheWrite, null, id);
    }
    for (const id of ["kimi-k3", "kimi-k3.1-pro", "qwen3.7-max", "minimax-m2.7", "gpt-6-sol", "claude-sonnet-5"]) {
      assert.ok(prices.find((p) => p.id === id).cacheWrite > 0, id);
    }
    const k2 = matchPrice("kimi-k2.7-code", { fxRate: 7.2 });
    assert.equal(k2.cacheWrite, k2.input);
  });

  it("matches k2.6", () => {
    const p = matchPrice("kimi-k2.6", { fxRate: 7.2 });
    assert.equal(p.id, "kimi-k2.6");
    assert.equal(p.output, 27.0);
  });

  it("prices gpt-6.1-sol at its announced rates", () => {
    for (const name of ["gpt-6.1-sol", "gpt-6.1", "codex/gpt-6.1-sol"]) {
      const p = matchPrice(name, { fxRate: 7.2 });
      assert.equal(p.id, "gpt-6.1-sol", name);
      assert.equal(p.input, 2.0 * 7.2, name);
      assert.equal(p.cacheHit, 0.1 * 7.2, name);
      assert.equal(p.cacheWrite, 2.5 * 7.2, name);
      assert.equal(p.output, 10.0 * 7.2, name);
      assert.equal(p.estimated, false, name);
    }
  });

  it("maps the dated deepseek flash suffix to the flash price row", () => {
    const p = matchPrice("deepseek-v4.1-flash-1017", { fxRate: 7.2, time: Date.UTC(2026, 9, 20, 2) });
    assert.equal(p.id, "deepseek-flash");
    assert.equal(p.input, 2.0);
    assert.equal(p.estimated, false);
  });

  it("maps context-limited and client-prefixed deepseek flash variants to the same row", () => {
    // -512k is a context-limited serving variant; sn- is a client routing
    // prefix. Same model, same price — none of these may fall back to the
    // Kimi estimate.
    for (const name of ["deepseek-v4.1-flash-1017-512k", "sn-deepseek-v4.1-flash-1017", "DeepSeek-V4.1-Flash-512K"]) {
      const p = matchPrice(name, { fxRate: 7.2, time: Date.UTC(2026, 9, 20, 2) });
      assert.equal(p.id, "deepseek-flash", name);
      assert.equal(p.estimated, false, name);
    }
  });

  it("strips routing prefixes and serving suffixes for all vendors with erosion guards", () => {
    const { matchRow } = require("../src/pricing");
    // Patterned noise (routing prefix, dated build, context tier) strips
    // confidently and keeps the official-price badge.
    for (const name of ["k3.1-pro-256k", "deepseek-v4.1-flash-1017-512k", "sn-deepseek-v4.1-flash-1017", "sn-glm-5-3-flash", "glm-5-3-flash-512k"]) {
      const row = matchRow(name);
      assert.ok(row, name);
      assert.equal(row.estimated, false, `${name} must not be flagged estimated`);
    }
    // An UNKNOWN word suffix strips only as a cautious guess: the row is
    // found but flagged estimated so the dashboard shows the uncertainty.
    const guess = matchRow("deepseek-flash-turbo");
    assert.equal(guess.id, "deepseek-flash");
    assert.equal(guess.estimated, true);
    // Version segments are model identity: stripping "pro" from
    // deepseek-v4-pro must not be needed (direct hit), and a version-looking
    // trailing segment must never be eroded to a sibling price row.
    assert.equal(matchRow("deepseek-v4-pro").id, "deepseek-v4-pro");
    assert.equal(matchRow("glm-5.3").id, "glm-5.3");
    assert.equal(matchRow("glm-5.3").estimated, false);
    // Generic tokens carry no identity: an id eroding to one must fall back
    // to the estimate instead of substring-landing on an unrelated row.
    assert.equal(matchRow("model-router"), null);
    assert.equal(matchRow("gemini-default"), null);
    // True unknowns stay unresolved.
    assert.equal(matchRow("grok-4.5-x"), null);
  });

  it("falls back for non-kimi models", () => {
    const p = matchPrice("grok-api/grok-4.5");
    assert.equal(p.estimated, true);
    assert.equal(p.id, "kimi-k2.6");
  });

  it("computes cost with cache", () => {
    const c = costForUsage("kimi-k2.6", {
      inputOther: 1_000_000,
      output: 1_000_000,
      inputCacheRead: 1_000_000,
      inputCacheCreation: 0,
    }, { settings: { fxRate: 7.2, customPrices: [] } });
    // ¥6.50 + ¥27.00 + ¥1.10 = ¥34.60 in the internal CNY ledger.
    assert.ok(Math.abs(c.total - 34.6) < 1e-9);
    assert.equal(c.estimated, false);
  });

  it("keeps Kimi's CNY price invariant when the display exchange rate changes", () => {
    const usage = { inputOther: 1_000_000, output: 1_000_000, inputCacheRead: 1_000_000 };
    for (const fxRate of [6.5, 7.2, 8]) {
      const cost = costForUsage("kimi-k2.6", usage, {
        settings: { currency: "CNY", fxRate, customPrices: [] },
      });
      assert.ok(Math.abs(cost.total - 34.6) < 1e-9);
    }
  });

  it("uses DeepSeek's peak price for V4 Flash and legacy aliases", () => {
    // Monday 2026-09-21 01:00 UTC — inside DeepSeek's weekday peak window.
    const c = costForUsage("deepseek/deepseek-chat", {
      time: Date.UTC(2026, 8, 21, 1, 0, 0),
      inputOther: 1_000_000,
      output: 1_000_000,
      inputCacheRead: 1_000_000,
    }, { skipSettings: true });
    assert.equal(matchPrice("DeepSeek-V4-Flash", { time: Date.UTC(2026, 8, 21, 1) }).id, "deepseek-flash");
    assert.ok(Math.abs(c.total - 10.04) < 1e-9);
    assert.equal(c.estimated, false);
  });

  it("uses DeepSeek's half-price off-peak rate from the request time", () => {
    // Monday 2026-09-21 04:00 UTC — immediately after the peak window.
    const c = costForUsage("DeepSeek-V4-Pro", {
      time: Date.UTC(2026, 8, 21, 4, 0, 0),
      inputOther: 1_000_000,
      output: 1_000_000,
      inputCacheRead: 1_000_000,
    }, { skipSettings: true });
    assert.ok(Math.abs(c.total - 36.3 / 2) < 1e-9);
    assert.equal(c.estimated, false);
  });

  it("marks DeepSeek costs as estimated when the request time is unavailable", () => {
    const c = costForUsage("deepseek-flash", { output: 1_000_000 }, { skipSettings: true });
    assert.equal(c.total, 8);
    assert.equal(c.estimated, true);
  });

  it("uses DeepSeek's matching rate for blank custom-price components", () => {
    const c = costForUsage("deepseek-flash", {
      time: Date.UTC(2026, 8, 21, 4, 0, 0),
      inputOther: 1_000_000,
      output: 1_000_000,
      inputCacheRead: 1_000_000,
    }, {
      settings: {
        fxRate: 7.2,
        customPrices: [{ model: "deepseek-flash", input: 0.2, cacheHit: null, output: null, currency: "USD" }],
      },
    });
    assert.ok(Math.abs(c.total - (0.2 * 7.2 + 4.02)) < 1e-9);
    assert.equal(c.estimated, false);
  });

  it("keeps the official cache-write tiers when only the input rate is customised", () => {
    // Regression: cacheWrite used to be derived from the custom `input`, which
    // silently overwrote the official 1.25× short tier and the separate long
    // tier. A user overriding one rate must not re-price the other components.
    const settings = {
      fxRate: 7.2,
      customPrices: [{ model: "claude-sonnet-4-5", currency: "USD", input: 2, cacheHit: null, output: null }],
    };
    const short = { inputCacheCreation: 1_000_000, inputCacheCreationShort: 1_000_000, inputCacheCreationLong: 0 };
    const long = { inputCacheCreation: 1_000_000, inputCacheCreationShort: 0, inputCacheCreationLong: 1_000_000 };
    const officialShort = costForUsage("claude-sonnet-4-5", short, { settings: { fxRate: 7.2, customPrices: [] } });
    const customShort = costForUsage("claude-sonnet-4-5", short, { settings });
    assert.ok(Math.abs(customShort.total - officialShort.total) < 1e-9, "short cache-write tier unchanged");
    const officialLong = costForUsage("claude-sonnet-4-5", long, { settings: { fxRate: 7.2, customPrices: [] } });
    const customLong = costForUsage("claude-sonnet-4-5", long, { settings });
    assert.ok(Math.abs(customLong.total - officialLong.total) < 1e-9, "long cache-write tier unchanged");
    // The customised input rate itself still applies.
    const inputOnly = costForUsage("claude-sonnet-4-5", { inputOther: 1_000_000 }, { settings });
    assert.ok(Math.abs(inputOnly.total - 2 * 7.2) < 1e-9);
  });

  it("honours an explicit cache-write override on a custom price", () => {
    const c = costForUsage("claude-sonnet-4-5", {
      inputCacheCreation: 1_000_000,
      inputCacheCreationShort: 1_000_000,
      inputCacheCreationLong: 0,
    }, {
      settings: {
        fxRate: 7.2,
        customPrices: [
          { model: "claude-sonnet-4-5", currency: "CNY", input: 1, cacheWrite: 3, cacheWriteLong: 9 },
        ],
      },
    });
    assert.ok(Math.abs(c.total - 3) < 1e-9);
  });

  it("lists every built-in official price family for the web price table", () => {
    const prices = listPrices({ fxRate: 7.2 });
    const ids = new Set(prices.map((p) => p.id));
    assert.ok(ids.has("kimi-k3"));
    assert.ok(ids.has("kimi-k3.1-pro"));
    assert.ok(ids.has("kimi-k3.1-pro-highspeed"));
    assert.ok(ids.has("kimi-k2.7-code-highspeed"));
    assert.ok(ids.has("deepseek-flash"));
    assert.ok(ids.has("deepseek-v4-pro"));
    assert.ok(ids.has("glm-5.3"));
    assert.ok(ids.has("glm-5.3-flash"));
    assert.ok(ids.has("gpt-6-sol"));
    assert.ok(ids.has("gpt-6-luna"));
    assert.ok(ids.has("gpt-5.6-sol"));
    const kimiK3 = prices.find((p) => p.id === "kimi-k3");
    assert.equal(kimiK3.nativeCurrency, "CNY");
    assert.equal(kimiK3.input, 20);
    const peakFlash = prices.find((p) => p.id === "deepseek-flash" && p.period === "peak");
    const offPeakFlash = prices.find((p) => p.id === "deepseek-flash" && p.period === "offPeak");
    assert.equal(peakFlash.nativeCurrency, "CNY");
    assert.equal(peakFlash.input, 2);
    assert.equal(offPeakFlash.output, 4);
    assert.equal(prices.find((p) => p.id === "qwen3.6-flash").input, 0.25 * 7.2);
    assert.equal(prices.find((p) => p.id === "qwen3.6-flash").output, 1.5 * 7.2);
    assert.equal(prices.find((p) => p.id === "qwen3.5-plus").input, 0.4 * 7.2);
    assert.equal(prices.find((p) => p.id === "qwen3.5-plus").output, 2.4 * 7.2);
    const minimaxM4 = prices.find((p) => p.id === "minimax-m4");
    assert.equal(minimaxM4.nativeCurrency, "USD");
    assert.equal(minimaxM4.input, 0.8 * 7.2);
    assert.equal(minimaxM4.cacheHit, 0.05 * 7.2);
    assert.equal(minimaxM4.output, 3.1 * 7.2);
    assert.equal(minimaxM4.sourceUrl, "https://platform.minimax.io/docs/pricing/overview");
    const minimaxM3 = prices.find((p) => p.id === "minimax-m3");
    assert.equal(minimaxM3.nativeCurrency, "CNY");
    assert.equal(minimaxM3.input, 2.1);
    assert.equal(minimaxM3.output, 8.4);
    assert.ok(prices.every((p) => /^https:\/\//.test(p.sourceUrl)));
    assert.equal(prices.find((p) => p.id === "gpt-6-sol").sourceUrl, "https://developers.openai.com/api/docs/models/gpt-6-sol");
  });

  it("prices the Gemini 4 family at the official November 2026 USD rates", () => {
    const prices = listPrices({ fxRate: 7.2 });
    const carbon = prices.find((p) => p.id === "gemini-4-carbon");
    assert.deepEqual([carbon.input, carbon.cacheHit, carbon.output], [2.0, 0.1, 10.0].map((v) => v * 7.2));
    assert.equal(carbon.nativeCurrency, "USD");
    assert.equal(carbon.cacheWrite, null); // implicit caching only — no write meter
    const argon = prices.find((p) => p.id === "gemini-4-argon");
    assert.deepEqual([argon.input, argon.cacheHit, argon.output], [2.0, 0.1, 10.0].map((v) => v * 7.2));
    const neon = prices.find((p) => p.id === "gemini-4-neon");
    assert.deepEqual([neon.input, neon.cacheHit, neon.output], [3.0, 0.15, 15.0].map((v) => v * 7.2));
    const hydrogen = prices.find((p) => p.id === "gemini-4-hydrogen");
    assert.deepEqual([hydrogen.input, hydrogen.cacheHit, hydrogen.output], [1.5, 0.075, 7.5].map((v) => v * 7.2));
    assert.equal(hydrogen.context, 1_048_576);
    assert.equal(hydrogen.sourceUrl, "https://ai.google.dev/gemini-api/docs/pricing");
  });

  it("prices Antigravity thinking-level variants as the bare Gemini 4 model", () => {
    // Antigravity records gemini-4-hydrogen-xhigh / -high / -medium / -low —
    // serving variants of the same list-price model, stripped by the variant
    // ladder. Must never fall back to the Kimi estimate.
    for (const name of ["gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-high", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low"]) {
      const p = matchPrice(name, { fxRate: 7.2 });
      assert.equal(p.id, "gemini-4-hydrogen", name);
      assert.equal(p.estimated, false, name);
      assert.equal(p.input, 1.5 * 7.2, name);
      assert.equal(p.output, 7.5 * 7.2, name);
    }
    const cost = costForUsage("gemini-4-hydrogen-xhigh", {
      inputOther: 10025, output: 280, inputCacheRead: 0, inputCacheCreation: 0, time: Date.now(),
    }, { skipSettings: true });
    assert.ok(cost.total > 0);
    assert.equal(cost.priceId, "gemini-4-hydrogen");
    assert.equal(cost.estimated, false);
  });

  it("completes the Gemini 3.x price sheet at the official rates", () => {
    const prices = listPrices({ fxRate: 7.2 });
    const pro = prices.find((p) => p.id === "gemini-3.1-pro");
    assert.deepEqual([pro.input, pro.cacheHit, pro.output], [2.0, 0.2, 12.0].map((v) => v * 7.2));
    assert.equal(matchPrice("gemini-3.1-pro-preview", { fxRate: 7.2 }).id, "gemini-3.1-pro");
    // Introductory flash rate ($0.75/$3.75 through 2026-12-31, then doubles).
    for (const id of ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"]) {
      const row = prices.find((p) => p.id === id);
      assert.ok(row, id);
      assert.deepEqual([row.input, row.output], [0.75 * 7.2, 3.75 * 7.2], id);
    }
    // 3.5-flash routes to 3.6-flash at its rate.
    assert.equal(matchPrice("gemini-3.5-flash", { fxRate: 7.2 }).id, "gemini-3.6-flash");
    const lite35 = prices.find((p) => p.id === "gemini-3.5-flash-lite");
    assert.deepEqual([lite35.input, lite35.output], [0.3 * 7.2, 2.5 * 7.2]);
    const lite31 = prices.find((p) => p.id === "gemini-3.1-flash-lite");
    assert.deepEqual([lite31.input, lite31.output], [0.25 * 7.2, 1.5 * 7.2]);
    const lite25 = prices.find((p) => p.id === "gemini-2.5-flash-lite");
    assert.deepEqual([lite25.input, lite25.output], [0.1 * 7.2, 0.4 * 7.2]);
  });

  it("applies the Gemini 3.1 Pro 200K long-context tier to a whole request", () => {
    const row = require("../src/pricing").matchRow("gemini-3.1-pro");
    assert.equal(row.longContextThreshold, 200_000);
    const shortReq = matchPrice("gemini-3.1-pro", { fxRate: 7.2, inputTokens: 150_000 });
    assert.equal(shortReq.input, 2.0 * 7.2);
    assert.equal(shortReq.output, 12.0 * 7.2);
    const longReq = matchPrice("gemini-3.1-pro", { fxRate: 7.2, inputTokens: 250_000 });
    assert.equal(longReq.input, 4.0 * 7.2);
    assert.equal(longReq.output, 18.0 * 7.2);
  });

  it("uses BigModel China's CNY prices without applying fxRate", () => {
    for (const fxRate of [6.5, 7.2, 8]) {
      const flash = matchPrice("GLM-5.3-Flash", { fxRate });
      const flagship = matchPrice("glm-5.3", { fxRate });
      assert.equal(flash.input, 0.8);
      assert.equal(flash.cacheHit, 0.23);
      assert.equal(flash.cacheWrite, 0);
      assert.equal(flash.output, 2.8);
      assert.equal(flagship.input, 8);
      assert.equal(flagship.cacheWrite, 0);
      assert.equal(flagship.output, 28);
    }
  });

  it("applies fxRate only to OpenAI prices", () => {
    assert.equal(matchPrice("gpt-5.6-sol", { fxRate: 7 }).input, 28);
    assert.equal(matchPrice("gpt-5.6-sol", { fxRate: 8 }).input, 32);
    assert.equal(toDisplay(28, { currency: "USD", fxRate: 7 }), 4);
  });

  it("prices GPT-6 Sol and Luna at official Standard USD rates before CNY conversion", () => {
    const prices = listPrices({ fxRate: 7.2 });
    const sol = prices.find((p) => p.id === "gpt-6-sol");
    const luna = prices.find((p) => p.id === "gpt-6-luna");
    assert.deepEqual([sol.input, sol.cacheHit, sol.cacheWrite, sol.output],
      [2, 0.2, 2.5, 10].map((rate) => rate * 7.2));
    assert.deepEqual([luna.input, luna.cacheHit, luna.cacheWrite, luna.output],
      [0.1, 0.01, 0.125, 0.5].map((rate) => rate * 7.2));
    assert.equal(sol.nativeCurrency, "USD");
    assert.equal(luna.nativeCurrency, "USD");
    assert.equal(matchPrice("codex/gpt-6-sol", { fxRate: 7.2 }).id, "gpt-6-sol");
    assert.equal(matchPrice("gpt-6-luna", { fxRate: 7.2 }).id, "gpt-6-luna");
  });

  it("applies GPT-6 long-context rates to an entire request above 272K input", () => {
    const usage = {
      inputOther: 272_001,
      inputCacheRead: 1_000,
      inputCacheCreation: 1_000,
      output: 1_000,
    };
    const cost = costForUsage("gpt-6-luna", usage, {
      settings: { fxRate: 7.2, customPrices: [] },
    });
    // Unknown TTL uses the simple average of the $0.25/$0.50 long-context write rates.
    const expectedUsd = (272_001 * 0.2 + 1_000 * 0.02 + 1_000 * 0.375 + 1_000 * 0.75) / 1e6;
    assert.ok(Math.abs(cost.total - expectedUsd * 7.2) < 1e-12);
    assert.equal(cost.priceId, "gpt-6-luna");
  });

  it("uses the published GPT-5.6 long-context and cache-write rates", () => {
    const c = costForUsage("gpt-5.6-sol", {
      inputOther: 272_001,
      inputCacheRead: 1_000,
      inputCacheCreation: 1_000,
      output: 1_000,
    }, { skipSettings: true, settings: { fxRate: 7.2, customPrices: [] } });
    // Over 272K: input/cache x2, output x1.5; unknown TTL averages $10/$20 writes.
    const expected = ((272_001 * 8) + (1_000 * 0.8) + (1_000 * 15) + (1_000 * 30)) / 1e6;
    assert.ok(Math.abs(c.total - expected * 7.2) < 1e-12);
  });

  it("keeps DeepSeek's CNY price invariant when the display exchange rate changes", () => {
    const usage = {
      time: Date.UTC(2026, 8, 21, 1, 0, 0),
      inputOther: 1_000_000,
      output: 1_000_000,
      inputCacheRead: 1_000_000,
    };
    for (const fxRate of [6.5, 7.2, 8]) {
      const cost = costForUsage("deepseek-flash", usage, {
        settings: { currency: "CNY", fxRate, customPrices: [] },
      });
      // Flash peak: ¥2 input + ¥8 output + ¥0.04 cache hit per 1M.
      assert.ok(Math.abs(cost.total - 10.04) < 1e-9);
    }
  });

  it("uses DeepSeek's off-peak rate on a Chinese statutory holiday", () => {
    // 2026-09-25 09:00 Beijing is the Mid-Autumn Festival holiday.
    const p = matchPrice("deepseek-flash", {
      time: Date.UTC(2026, 8, 25, 1, 0, 0),
      fxRate: 7.2,
    });
    assert.equal(p.input, 1);
  });

  it("matches Antigravity display names directly for peer-sync pricing parity", () => {
    const cases = [
      ["Claude Opus 5.5 (High)", "claude-opus-5-5"],
      ["Claude Opus 4.6 (Thinking)", "claude-opus-5"],
      ["Orchestrator (Argon)", "gemini-4-argon"],
      ["Orchestrator (Carbon)", "gemini-4-carbon"],
      ["Gemini 4 Hydrogen (Orchestrator)", "gemini-4-hydrogen"],
    ];
    for (const [display, expectedId] of cases) {
      const p = matchPrice(display, { fxRate: 7.2 });
      assert.equal(p.id, expectedId, display);
      assert.equal(p.estimated, false, display);
    }
  });

  it("covers the latest GPT-6.2/6.1-terra, GLM-5.x, Grok-4.x, Composer-2.5, Kimi K2.8 and Hy4 rows", () => {
    const astra62 = matchPrice("gpt-6.2-astra", { fxRate: 7.2 });
    assert.deepEqual([astra62.id, astra62.input, astra62.cacheHit, astra62.output, astra62.estimated],
      ["gpt-6.2-astra", 8 * 7.2, 0.4 * 7.2, 40 * 7.2, false]);
    const sol62 = matchPrice("gpt-6.2-sol", { fxRate: 7.2 });
    assert.deepEqual([sol62.id, sol62.input, sol62.cacheHit, sol62.output, sol62.estimated],
      ["gpt-6.2-sol", 2 * 7.2, 0.1 * 7.2, 10 * 7.2, false]);
    const terra61 = matchPrice("gpt-6.1-terra", { fxRate: 7.2 });
    assert.deepEqual([terra61.id, terra61.input, terra61.cacheHit, terra61.output, terra61.estimated],
      ["gpt-6.1-terra", 1 * 7.2, 0.05 * 7.2, 5 * 7.2, false]);
    const gpt55 = matchPrice("gpt-5.5", { fxRate: 7.2 });
    assert.deepEqual([gpt55.id, gpt55.input, gpt55.output, gpt55.estimated],
      ["gpt-5.5", 5 * 7.2, 30 * 7.2, false]);

    for (const k28 of ["K2.8-Preview-256k", "K2.8 Preview 512k", "kimi-k2.8-preview"]) {
      const p = matchPrice(k28, { fxRate: 7.2 });
      assert.equal(p.id, "kimi-k2.8-preview", k28);
      assert.equal(p.input, 6.5, k28);
      assert.equal(p.output, 27.0, k28);
      assert.equal(p.estimated, false, k28);
    }

    const grok = matchPrice("grok-4.7-xhigh", { fxRate: 7.2 });
    assert.deepEqual([grok.id, grok.input, grok.cacheHit, grok.output, grok.estimated],
      ["grok-4.7", 2 * 7.2, 0.5 * 7.2, 6 * 7.2, false]);
    const grokLong = matchPrice("grok-4.7", { fxRate: 7.2, inputTokens: 210_000 });
    assert.equal(grokLong.output, 12 * 7.2);
    const grokFast = matchPrice("grok-4.7-xhigh-fast", { fxRate: 7.2 });
    assert.deepEqual([grokFast.id, grokFast.input, grokFast.cacheHit, grokFast.output, grokFast.estimated],
      ["grok-4.7-fast", 4 * 7.2, 1 * 7.2, 12 * 7.2, false]);

    const compStd = matchPrice("composer-2.5", { fxRate: 7.2 });
    assert.deepEqual([compStd.id, compStd.input, compStd.cacheHit, compStd.output, compStd.estimated],
      ["composer-2.5", 0.5 * 7.2, 0.2 * 7.2, 2.5 * 7.2, false]);
    const compFast = matchPrice("composer-2.5-fast", { fxRate: 7.2 });
    assert.deepEqual([compFast.id, compFast.input, compFast.output, compFast.estimated],
      ["composer-2.5-fast", 3 * 7.2, 15 * 7.2, false]);

    const glm54 = matchPrice("glm-5.4", { fxRate: 7.2 });
    assert.deepEqual([glm54.id, glm54.input, glm54.cacheHit, glm54.output, glm54.estimated], ["glm-5.4", 8, 2, 28, false]);
    const glm53x = matchPrice("glm-5.3-flashx", { fxRate: 7.2 });
    assert.deepEqual([glm53x.id, glm53x.input, glm53x.output, glm53x.estimated], ["glm-5.3-flashx", 2, 7, false]);
    const glm47 = matchPrice("glm-4.7", { fxRate: 7.2 });
    assert.deepEqual([glm47.id, glm47.input, glm47.output, glm47.estimated], ["glm-4.7", 3, 14, false]);
    assert.equal(matchPrice("hy4-preview", { fxRate: 7.2 }).id, "hy4");
  });
});
