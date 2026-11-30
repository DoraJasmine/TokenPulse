"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { buildSync } = require("esbuild");

const WEB_SRC = path.join(__dirname, "..", "web", "src");

function ensureBrowserGlobals() {
  const storage = new Map();
  const localStorageStub = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  const winStub = {
    localStorage: localStorageStub,
    location: { pathname: "/", href: "http://127.0.0.1:3847/", search: "" },
    history: { pushState: () => {}, replaceState: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  };
  if (!global.window) global.window = winStub;
  if (!global.localStorage) global.localStorage = localStorageStub;
  if (!global.history) global.history = winStub.history;
  if (!global.location) global.location = winStub.location;
  if (!global.document) {
    const fakeNode = () => ({ setAttribute: () => {}, appendChild: () => {}, style: {}, sheet: null });
    global.document = {
      documentElement: { classList: { add: () => {}, remove: () => {}, toggle: () => {} }, lang: "zh-CN" },
      head: fakeNode(),
      body: fakeNode(),
      title: "",
      getElementsByTagName: () => [fakeNode()],
      createElement: () => fakeNode(),
      createTextNode: () => fakeNode(),
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  }
}

function bundleWebEntry(entryRelPath) {
  ensureBrowserGlobals();
  const entry = path.join(WEB_SRC, entryRelPath);
  const res = buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    alias: { "@": WEB_SRC },
    external: ["react", "react-dom", "react-dom/*", "react/jsx-runtime"],
    loader: { ".css": "empty", ".svg": "text", ".png": "dataurl" },
    logLevel: "silent",
  });
  const code = res.outputFiles[0].text;
  const mod = { exports: {} };
  const fn = new Function("require", "module", "exports", "__filename", "__dirname", code);
  fn(require, mod, mod.exports, entry, path.dirname(entry));
  return mod.exports;
}

test("frontend i18n: zh and en locales stay key-parity complete", () => {
  const { messages } = bundleWebEntry("i18n.js");
  const zhKeys = Object.keys(messages.zh || {}).sort();
  const enKeys = Object.keys(messages.en || {}).sort();
  const missingInEn = zhKeys.filter((k) => !Object.prototype.hasOwnProperty.call(messages.en, k));
  const missingInZh = enKeys.filter((k) => !Object.prototype.hasOwnProperty.call(messages.zh, k));
  assert.deepEqual(missingInEn, [], `missing keys in en: ${missingInEn.join(", ")}`);
  assert.deepEqual(missingInZh, [], `missing keys in zh: ${missingInZh.join(", ")}`);
  assert.ok(zhKeys.length > 50);
  // Sanity: critical UI filter keys added during code review exist in both locales.
  for (const key of ["filterClear", "filterSearch"]) {
    assert.equal(typeof messages.zh[key], "string");
    assert.equal(typeof messages.en[key], "string");
  }
});

test("frontend components: marks, charts, filters, and workspace panels render cleanly without ReferenceErrors", () => {
  const { messages } = bundleWebEntry("i18n.js");
  const t = (k) => messages.zh[k] || k;
  const { ProviderMark } = bundleWebEntry("components/usage/ProviderMark.jsx");
  const { ModelMark } = bundleWebEntry("components/usage/ModelMark.jsx");
  const { FilterMultiSelect } = bundleWebEntry("components/FilterMultiSelect.jsx");
  const { ProviderAreaChart } = bundleWebEntry("components/usage/ProviderAreaChart.jsx");
  const { WorkspacePanel, WorkspaceTable } = bundleWebEntry("components/insights/WorkspacePanel.jsx");

  const markHtml = renderToStaticMarkup(
    React.createElement(
      "div",
      null,
      React.createElement(ProviderMark, { tool: "kimi-code", label: "Kimi Code", title: "Kimi Code" }),
      React.createElement(ProviderMark, { tool: "codex", label: "Codex" }),
      React.createElement(ModelMark, { model: "o4-mini", label: "o4-mini", title: "o4-mini" })
    )
  );
  assert.ok(markHtml.includes('role="img"'));
  assert.ok(markHtml.includes("<title>o4-mini</title>"));

  const filterHtml = renderToStaticMarkup(
    React.createElement(FilterMultiSelect, {
      ariaLabel: "工具",
      allLabel: "全部",
      value: ["kimi-code"],
      options: [
        { value: "kimi-code", label: "Kimi Code" },
        { value: "codex", label: "Codex" },
      ],
      onChange: () => {},
      clearLabel: t("filterClear"),
      searchPlaceholder: t("filterSearch"),
    })
  );
  assert.ok(filterHtml.includes("Kimi Code"));

  const chartHtml = renderToStaticMarkup(
    React.createElement(ProviderAreaChart, {
      labels: ["2026-11-28", "2026-11-29"],
      series: [{ key: "kimi-code", label: "Kimi Code", color: "#2dd4bf", values: [1000, 2000], valuesCost: [1.5, 3.0] }],
      metric: "tokens",
      moneyCfg: { currency: "CNY", symbol: "¥", fxRate: 6.67 },
      t,
    })
  );
  assert.ok(chartHtml.includes("Kimi Code"));

  const wsRows = [
    {
      workspaceKey: "ws-1",
      workspaceName: "DoraMonitor",
      scope: "local",
      devices: ["local"],
      tools: [{ tool: "kimi-code", requests: 2, totalTokens: 3000 }],
      requests: 2,
      totalTokens: 3000,
      inputOther: 1000,
      output: 2000,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    },
  ];
  const wsPanelHtml = renderToStaticMarkup(
    React.createElement(WorkspacePanel, {
      workspaces: wsRows,
      activeKey: "all",
      onSelect: () => {},
      t,
      locale: "zh-CN",
      onAliasesChanged: () => {},
      aliases: {},
      toolById: new Map([["kimi-code", { id: "kimi-code", label: "Kimi Code", color: "#2dd4bf" }]]),
    })
  );
  assert.ok(wsPanelHtml.includes("DoraMonitor"));

  const wsTableHtml = renderToStaticMarkup(
    React.createElement(WorkspaceTable, {
      workspaces: wsRows,
      t,
      locale: "zh-CN",
      aliases: {},
    })
  );
  assert.ok(wsTableHtml.includes("<table") && wsTableHtml.includes("DoraMonitor"));
});

test("frontend pages: App and primary pages smoke-render via SSR", () => {
  const { messages } = bundleWebEntry("i18n.js");
  const t = (k) => messages.zh[k] || k;
  const moneyCfg = { currency: "CNY", symbol: "¥", fxRate: 6.67 };

  const { HomePage } = bundleWebEntry("pages/HomePage.jsx");
  const { UsageInsightsPage } = bundleWebEntry("pages/UsageInsightsPage.jsx");
  const QuotaDetailsPage = bundleWebEntry("pages/QuotaDetailsPage.jsx").default;
  const ToolsSettingsPage = bundleWebEntry("pages/ToolsSettingsPage.jsx").default;
  const { PricesPage } = bundleWebEntry("pages/PricesPage.jsx");
  const SyncSettingsPage = bundleWebEntry("pages/SyncSettingsPage.jsx").default;
  const App = bundleWebEntry("App.jsx").default;

  const outputs = [
    renderToStaticMarkup(React.createElement(HomePage, { t, locale: "zh-CN", moneyCfg, quotaRefreshSignal: 0 })),
    renderToStaticMarkup(
      React.createElement(UsageInsightsPage, {
        data: { storeEnabled: true, tools: [], peerTools: [] },
        settings: { dashboard: { dailyRange: "30d", heatmapRange: "30d", hiddenTools: [] } },
        t,
        locale: "zh-CN",
        moneyCfg,
        loading: false,
        error: null,
        range: "30d",
        setRange: () => {},
        tool: "all",
        device: "all",
        toolsSel: [],
        devicesSel: [],
        workspacesSel: [],
        modelsSel: [],
        wsFilter: "all",
        modelFilter: "all",
        setWsFilter: () => {},
        setModelFilter: () => {},
        setFilterPrefs: () => {},
        loadSummary: () => {},
      })
    ),
    renderToStaticMarkup(React.createElement(QuotaDetailsPage, { t, locale: "zh-CN", onSettingsChanged: () => {} })),
    renderToStaticMarkup(React.createElement(ToolsSettingsPage, { t, onSaved: () => {} })),
    renderToStaticMarkup(React.createElement(PricesPage, { t, locale: "zh-CN", onSaved: () => {} })),
    renderToStaticMarkup(React.createElement(SyncSettingsPage, { t, locale: "zh-CN", onSaved: () => {}, onSynced: () => {} })),
    renderToStaticMarkup(React.createElement(App)),
  ];

  for (const html of outputs) {
    assert.equal(typeof html, "string");
    assert.ok(html.length > 0);
  }
});

test("frontend components: SpeedValue renders = / ≈ prefix and small tok/s unit", () => {
  const { SpeedValue } = bundleWebEntry("components/usage/SpeedValue.jsx");
  assert.equal(renderToStaticMarkup(React.createElement(SpeedValue, { speed: null })), "—");

  const approxHtml = renderToStaticMarkup(React.createElement(SpeedValue, { speed: 167.4, approx: true }));
  assert.ok(approxHtml.includes("≈167"), approxHtml);
  assert.ok(approxHtml.includes("tok/s") && approxHtml.includes("text-[10px]"), approxHtml);

  const exactHtml = renderToStaticMarkup(React.createElement(SpeedValue, { speed: 36.2, approx: false }));
  assert.ok(exactHtml.includes("=36.2"), exactHtml);
  assert.ok(exactHtml.includes("tok/s") && exactHtml.includes("text-[10px]"), exactHtml);
});

test("frontend components: CustomRangePicker renders presets, datetime inputs, and calendar", () => {
  const { messages } = bundleWebEntry("i18n.js");
  const t = (k) => messages.zh[k] || k;
  const { CustomRangePicker } = bundleWebEntry("components/usage/CustomRangePicker.jsx");
  const from = new Date(2026, 10, 23, 0, 0, 0, 0).getTime();
  const to = new Date(2026, 10, 29, 15, 52, 0, 0).getTime();
  const html = renderToStaticMarkup(
    React.createElement(CustomRangePicker, {
      t,
      locale: "zh",
      range: "custom",
      customFrom: from,
      customTo: to,
      liveEnd: false,
      onConfirm: () => {},
      onCancel: () => {},
    })
  );
  assert.ok(html.includes("近 14 天"), html);
  assert.ok(html.includes("支持日期与时间"), html);
  assert.ok(html.includes("2026/11/23") && html.includes("00:00"), html);
  assert.ok(html.includes("2026/11/29") && html.includes("15:51"), html);
  assert.ok(html.includes("结束时间跟随当前时刻"), html);
  assert.ok(html.includes("2026年11月"), html);
});


test("settings center renders every section and project/about information", () => {
  const { messages } = bundleWebEntry("i18n.js");
  const t = (key) => messages.zh[key] || key;
  const SettingsPage = bundleWebEntry("pages/SettingsPage.jsx").default;
  for (const [tab, expected] of [
    ["general", messages.zh.displayTitle],
    ["tools", messages.zh.toolsSettingsTitle],
    ["prices", messages.zh.scanning],
    ["sync", messages.zh.syncSettingsTitle],
    ["about", messages.zh.connectionTitle],
  ]) {
    const html = renderToStaticMarkup(React.createElement(SettingsPage, {
      t,
      locale: "zh",
      activeTab: tab,
      theme: "dark",
      onTabChange: () => {},
      onSaved: () => {},
      onPricingSaved: () => {},
      onSyncSaved: () => {},
      onCheckUpdate: () => {},
      onThemeChange: () => {},
      onLocaleChange: () => {},
    }));
    assert.ok(html.includes(expected), `${tab} should render ${expected}`);
  }
  const about = renderToStaticMarkup(React.createElement(SettingsPage, {
    t,
    locale: "zh",
    activeTab: "about",
    theme: "dark",
  }));
  assert.ok(about.includes(messages.zh.projectRepository));
  assert.ok(about.includes(messages.zh.privacyTitle));
  assert.ok(about.includes(messages.zh.licenseTitle));
});

test("legacy sync URL and Tauri desktop shell use the new navigation", () => {
  global.window.location.pathname = "/sync";
  global.window.location.search = "";
  const App = bundleWebEntry("App.jsx").default;
  const webHtml = renderToStaticMarkup(React.createElement(App));
  assert.ok(webHtml.includes("设置"));
  assert.ok(webHtml.includes("同步设置"));

  global.window.__TAURI_INTERNALS__ = {};
  const desktopHtml = renderToStaticMarkup(React.createElement(App));
  assert.ok(desktopHtml.includes("flex h-12 shrink-0 items-center"));
  assert.ok(desktopHtml.includes("flex h-screen flex-col overflow-hidden"));
  assert.ok(desktopHtml.includes("h-screen min-w-0 flex-1 overflow-auto"));
  delete global.window.__TAURI_INTERNALS__;
  global.window.location.pathname = "/";
});
