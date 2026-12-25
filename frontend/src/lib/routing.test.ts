import assert from "node:assert/strict";
import test from "node:test";
import {
  SCOPE_STORAGE_KEY,
  defaultQueryScope,
  parseRouteAndScope,
  saveQueryScope,
  serializeRouteUrl,
  type SharedQueryScope,
} from "./routing.ts";

const BASE_SCOPE: SharedQueryScope = {
  range: "today",
  customFrom: null,
  customTo: null,
  liveEnd: false,
  tools: [],
  devices: [],
};

test("defaultQueryScope defaults to today without localStorage", () => {
  const scope = defaultQueryScope();
  assert.equal(scope.range, "today");
  assert.deepEqual(scope.tools, []);
  assert.deepEqual(scope.devices, []);
});

test("legacy URLs map to modern routes cleanly", () => {
  assert.deepEqual(parseRouteAndScope("/mcp", "", BASE_SCOPE).route, {
    tab: "extensions",
    sessionDetail: null,
    extensionsSection: "mcp",
  });
  assert.deepEqual(parseRouteAndScope("/skills", "", BASE_SCOPE).route, {
    tab: "extensions",
    sessionDetail: null,
    extensionsSection: "skills",
  });
  assert.deepEqual(parseRouteAndScope("/tools", "", BASE_SCOPE).route, {
    tab: "extensions",
    sessionDetail: null,
    extensionsSection: "mcp",
  });
  assert.deepEqual(parseRouteAndScope("/sync", "", BASE_SCOPE).route, {
    tab: "settings",
    sessionDetail: null,
    settingsSection: "sync",
  });
  assert.equal(parseRouteAndScope("/", "", BASE_SCOPE).route.tab, "usage");
  assert.equal(parseRouteAndScope("/usage", "", BASE_SCOPE).route.tab, "usage");
  assert.equal(parseRouteAndScope("/quota", "", BASE_SCOPE).route.tab, "quota");
});

test("session detail deep link preserves tool, id, and scope", () => {
  const parsed = parseRouteAndScope(
    "/sessions/kimi-code/session_abc12345",
    "?scope=616263",
    BASE_SCOPE,
  );
  assert.deepEqual(parsed.route, {
    tab: "sessions",
    sessionDetail: {
      tool: "kimi-code",
      sessionId: "session_abc12345",
      sessionScope: "616263",
    },
  });
  assert.equal(
    serializeRouteUrl(parsed.route, BASE_SCOPE),
    "/sessions/kimi-code/session_abc12345?scope=616263",
  );
});

test("shared QueryScope round-trips non-secret filters through URL", () => {
  const parsed = parseRouteAndScope(
    "/usage",
    "?range=30d&tool=codex,claude-code&device=local,peer:abc&day=2026-04-10",
    BASE_SCOPE,
  );
  assert.equal(parsed.route.tab, "usage");
  assert.equal(parsed.scope.range, "30d");
  assert.deepEqual(parsed.scope.tools, ["codex", "claude-code"]);
  assert.deepEqual(parsed.scope.devices, ["local", "peer:abc"]);
  assert.equal(parsed.day, "2026-04-10");

  const serialized = serializeRouteUrl(parsed.route, parsed.scope, { day: parsed.day });
  assert.equal(
    serialized,
    "/usage?range=30d&tool=codex%2Cclaude-code&device=local%2Cpeer%3Aabc&day=2026-04-10",
  );
});

test("legacy root / normalizes to /usage while preserving all query filters", () => {
  const parsed = parseRouteAndScope(
    "/",
    "?range=7d&tool=antigravity&device=local&day=2026-12-16&ws=proj-a&model=gemini-4&session=sess_1",
    BASE_SCOPE,
  );
  assert.equal(parsed.route.tab, "usage");
  assert.equal(parsed.scope.range, "7d");
  assert.deepEqual(parsed.scope.tools, ["antigravity"]);
  assert.deepEqual(parsed.scope.devices, ["local"]);
  assert.equal(parsed.extras.ws, "proj-a");
  assert.equal(parsed.extras.model, "gemini-4");
  assert.equal(parsed.extras.session, "sess_1");
  assert.equal(
    serializeRouteUrl(parsed.route, parsed.scope, parsed.extras),
    "/usage?range=7d&tool=antigravity&device=local&day=2026-12-16&ws=proj-a&model=gemini-4&session=sess_1",
  );
});

test("custom range bounds round-trip without leaking secrets", () => {
  const parsed = parseRouteAndScope("/usage", "?from=1700000000000&to=1700086400000", BASE_SCOPE);
  assert.equal(parsed.scope.range, "custom");
  assert.equal(parsed.scope.customFrom, 1700000000000);
  assert.equal(parsed.scope.customTo, 1700086400000);
  assert.equal(parsed.scope.liveEnd, false);
  assert.equal(
    serializeRouteUrl(parsed.route, parsed.scope),
    "/usage?from=1700000000000&to=1700086400000&tool=all&device=all",
  );
});

test("all five settings sections round-trip through URL and legacy about falls back to general", () => {
  for (const section of ["general", "prices", "tools", "sync", "integrations"] as const) {
    const query = section === "general" ? "" : `?section=${section}`;
    const parsed = parseRouteAndScope("/settings", query, BASE_SCOPE);
    assert.deepEqual(parsed.route, {
      tab: "settings",
      sessionDetail: null,
      settingsSection: section,
    });
    assert.equal(
      serializeRouteUrl(parsed.route, BASE_SCOPE),
      section === "general" ? "/settings" : `/settings?section=${section}`,
    );
  }
  // Legacy `/settings?section=about` resolves cleanly into General (which now hosts About).
  const legacyAbout = parseRouteAndScope("/settings", "?section=about", BASE_SCOPE);
  assert.deepEqual(legacyAbout.route, {
    tab: "settings",
    sessionDetail: null,
    settingsSection: "general",
  });
  assert.equal(serializeRouteUrl(legacyAbout.route, BASE_SCOPE), "/settings");
});

test("invalid session path escapes return to the session list", () => {
  for (const path of ["/sessions/%/id", "/sessions/tool/%E0%A4"]) {
    assert.deepEqual(parseRouteAndScope(path, "", BASE_SCOPE).route, {
      tab: "sessions",
      sessionDetail: null,
    });
  }
});

test("a remote session link keeps the peer separate from the usage filter", () => {
  const route = {
    tab: "sessions" as const,
    sessionDetail: { tool: "codex", sessionId: "a/b", sessionScope: "abc", peerDevice: "a & b" },
  };
  const url = new URL(serializeRouteUrl(route, BASE_SCOPE), "https://localhost");
  assert.deepEqual(parseRouteAndScope(url.pathname, url.search, BASE_SCOPE).route, route);
});

test("shared defaults override the recipient's saved filters", () => {
  const url = new URL(
    serializeRouteUrl({ tab: "usage", sessionDetail: null }, BASE_SCOPE),
    "https://localhost",
  );
  const { scope } = parseRouteAndScope(url.pathname, url.search, {
    ...BASE_SCOPE,
    range: "custom",
    customFrom: 123,
    liveEnd: true,
    tools: ["codex"],
    devices: ["peer:abc"],
  });
  assert.deepEqual(scope, BASE_SCOPE);
});

test("inverted and invalid custom bounds normalize cleanly without producing 400 URLs or stored state", () => {
  const invertedParsed = parseRouteAndScope("/usage", "?from=2000&to=1000", BASE_SCOPE);
  assert.equal(invertedParsed.scope.range, "custom");
  assert.equal(invertedParsed.scope.customFrom, 1000);
  assert.equal(invertedParsed.scope.customTo, 2000);
  assert.equal(invertedParsed.scope.liveEnd, false);

  assert.equal(
    serializeRouteUrl(
      { tab: "usage", sessionDetail: null },
      { ...BASE_SCOPE, range: "custom", customFrom: 2000, customTo: 1000, liveEnd: false },
    ),
    "/usage?from=1000&to=2000&tool=all&device=all",
  );

  assert.equal(
    serializeRouteUrl(
      { tab: "usage", sessionDetail: null },
      { ...BASE_SCOPE, range: "custom", customFrom: -10, customTo: 1000, liveEnd: false },
    ),
    "/usage?range=today&tool=all&device=all",
  );

  const memoryStore = new Map<string, string>();
  const origStorage = (globalThis as { localStorage?: Storage }).localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => memoryStore.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memoryStore.set(key, value);
      },
      removeItem: (key: string) => {
        memoryStore.delete(key);
      },
    },
  });
  try {
    saveQueryScope({
      ...BASE_SCOPE,
      range: "custom",
      customFrom: 5000,
      customTo: 1000,
      liveEnd: false,
    });
    const loaded = defaultQueryScope();
    assert.equal(loaded.range, "custom");
    assert.equal(loaded.customFrom, 1000);
    assert.equal(loaded.customTo, 5000);

    memoryStore.set(
      SCOPE_STORAGE_KEY,
      JSON.stringify({ range: "custom", customFrom: -1, customTo: 500, liveEnd: false }),
    );
    const fallbackLoaded = defaultQueryScope();
    assert.equal(fallbackLoaded.range, "today");
    assert.equal(fallbackLoaded.customFrom, null);
    assert.equal(fallbackLoaded.customTo, null);
  } finally {
    if (origStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: origStorage,
      });
    }
  }
});

test("liveEnd custom scope drops a stale persisted customTo", () => {
  const memoryStore = new Map<string, string>();
  const origStorage = (globalThis as { localStorage?: Storage }).localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => memoryStore.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memoryStore.set(key, value);
      },
      removeItem: (key: string) => {
        memoryStore.delete(key);
      },
    },
  });
  try {
    memoryStore.set(
      SCOPE_STORAGE_KEY,
      JSON.stringify({ range: "custom", customFrom: 5000, customTo: 1000, liveEnd: true }),
    );
    const loaded = defaultQueryScope();
    assert.equal(loaded.range, "custom");
    assert.equal(loaded.customFrom, 5000);
    assert.equal(loaded.customTo, null);
    assert.equal(loaded.liveEnd, true);
  } finally {
    if (origStorage === undefined) {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    } else {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: origStorage,
      });
    }
  }
});
