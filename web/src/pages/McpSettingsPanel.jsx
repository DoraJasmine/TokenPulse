import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Activity, Download, Pencil, Plus, RefreshCw, Search, Trash2 } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import HubDeviceBar from "@/components/HubDeviceBar";
import { HubGlobalSection, HubProjectSection, HubScopeTabs } from "@/components/HubSections";
import { ProviderMark } from "@/components/usage/ProviderMark";
import {
  applyConfigManifest,
  applyMcpMatrix,
  checkMcpConnectivity,
  deleteMcpServer,
  fetchHubPeers,
  fetchMcpHub,
  importMcpFromApps,
  saveMcpServer,
  syncConfigManifest,
} from "@/lib/backend";
import { isToolHidden } from "@/lib/tool-visibility";
import { cn } from "@/lib/utils";

function McpDetailCard({ server, check, visibleApps, t }) {
  const spec = server?.server || {};
  const transport = spec.type || (spec.url ? "http" : "stdio");
  const endpoint =
    transport === "http" || transport === "sse"
      ? spec.url || ""
      : [spec.command, ...(Array.isArray(spec.args) ? spec.args : [])].filter(Boolean).join(" ");
  const envKeys = spec.env && typeof spec.env === "object" ? Object.keys(spec.env) : [];
  const headerKeys = spec.headers && typeof spec.headers === "object" ? Object.keys(spec.headers) : [];
  const enabledAppLabels = (visibleApps || [])
    .filter((a) => server?.apps?.[a.id] === true)
    .map((a) => a.label);
  if (!enabledAppLabels.length && server?.appId) {
    enabledAppLabels.push(server.appId);
  }
  const scopeText =
    server?.scope === "project"
      ? `${t("hubScopeProject")} · ${server.projectName || ""}`
      : server?.scope === "plugin"
        ? `${t("hubPluginTag")}${server.sourceLabel ? ` · ${server.sourceLabel}` : ""}`
        : t("hubScopeGlobal");

  return (
    <div className="space-y-2 text-xs">
      <div className="space-y-0.5">
        <div className="font-semibold text-sm text-foreground break-words">
          {server?.name || server?.id}
        </div>
        {server?.name && server?.name !== server?.id ? (
          <div className="font-mono text-[11px] text-muted-foreground break-all">{server.id}</div>
        ) : null}
      </div>
      {server?.description ? (
        <p className="text-muted-foreground leading-relaxed whitespace-pre-wrap break-words">
          {server.description}
        </p>
      ) : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-[11px]">
        <dt className="text-muted-foreground">{t("hubDetailScope")}</dt>
        <dd className="text-foreground break-words">{scopeText}</dd>
        {server?.projectPath || server?.livePath ? (
          <>
            <dt className="text-muted-foreground">{server?.projectPath ? t("hubDetailProject") : t("hubDetailPath")}</dt>
            <dd className="font-mono text-foreground break-all">{server.projectPath || server.livePath}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">{t("hubDetailTransport")}</dt>
        <dd className="font-mono text-foreground uppercase">{transport}</dd>
        {endpoint ? (
          <>
            <dt className="text-muted-foreground">{t("hubDetailEndpoint")}</dt>
            <dd className="font-mono text-foreground break-all">{endpoint}</dd>
          </>
        ) : null}
        {spec.cwd ? (
          <>
            <dt className="text-muted-foreground">cwd</dt>
            <dd className="font-mono text-foreground break-all">{spec.cwd}</dd>
          </>
        ) : null}
        {envKeys.length > 0 ? (
          <>
            <dt className="text-muted-foreground">{t("hubDetailEnvKeys")}</dt>
            <dd className="font-mono text-foreground break-all">{envKeys.join(", ")}</dd>
          </>
        ) : null}
        {headerKeys.length > 0 ? (
          <>
            <dt className="text-muted-foreground">{t("hubDetailHeaderKeys")}</dt>
            <dd className="font-mono text-foreground break-all">{headerKeys.join(", ")}</dd>
          </>
        ) : null}
        {check ? (
          <>
            <dt className="text-muted-foreground">{t("hubDetailCheck")}</dt>
            <dd className={check.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"}>
              {check.detail || (check.ok ? t("mcpStatusOk") : t("mcpStatusFail"))}
              {check.latencyMs ? ` (${check.latencyMs}ms)` : ""}
            </dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">{t("hubDetailEnabledApps")}</dt>
        <dd className="text-foreground">
          {enabledAppLabels.length ? enabledAppLabels.join(" · ") : t("hubDetailNone")}
        </dd>
      </dl>
    </div>
  );
}

const emptyForm = (projects = []) => ({
  id: "",
  name: "",
  type: "stdio",
  command: "",
  argsText: "",
  url: "",
  scope: "global",
  projectPath: projects[0]?.path || "",
  projectName: projects[0]?.name || "",
  apps: {},
  baseServer: null,
});

function serverSummary(server) {
  const spec = server?.server || {};
  const type = spec.type || (spec.url ? "http" : "stdio");
  if (type === "stdio") {
    const args = Array.isArray(spec.args) ? spec.args.join(" ") : "";
    return `${spec.command || ""}${args ? ` ${args}` : ""}`.trim() || "stdio";
  }
  return spec.url || type;
}

function formFromServer(server) {
  const spec = server.server || {};
  const type = spec.type || (spec.url ? "http" : "stdio");
  return {
    id: server.id,
    name: server.name || server.id,
    type: type === "sse" ? "sse" : type === "http" ? "http" : "stdio",
    command: spec.command || "",
    argsText: Array.isArray(spec.args) ? spec.args.join(" ") : "",
    url: spec.url || "",
    scope: server.scope === "project" ? "project" : "global",
    projectPath: server.projectPath || "",
    projectName: server.projectName || "",
    apps: { ...(server.apps || {}) },
    baseServer: server,
  };
}

function buildPayload(form, appsMeta) {
  const apps = {};
  for (const a of appsMeta) apps[a.id] = form.apps?.[a.id] === true;
  const prevSpec = form.baseServer?.server || {};
  const server =
    form.type === "stdio"
      ? {
          ...(prevSpec.env ? { env: prevSpec.env } : {}),
          ...(prevSpec.cwd ? { cwd: prevSpec.cwd } : {}),
          type: "stdio",
          command: form.command.trim(),
          args: form.argsText
            .trim()
            .split(/\s+/)
            .filter(Boolean),
        }
      : {
          ...(prevSpec.headers ? { headers: prevSpec.headers } : {}),
          type: form.type,
          url: form.url.trim(),
        };
  const scope = form.scope === "project" ? "project" : "global";
  return {
    ...(form.baseServer?.description ? { description: form.baseServer.description } : {}),
    ...(form.baseServer?.tags?.length ? { tags: form.baseServer.tags } : {}),
    id: form.id.trim(),
    name: (form.name || form.id).trim(),
    scope,
    ...(scope === "project" && form.projectPath ? { projectPath: form.projectPath } : {}),
    server,
    apps,
  };
}

/**
 * MCP enable matrix — CC Switch-style layout (connectivity check, single Name+Summary
 * column, per-app icon header with enabled counts), rendered with DoraMonitor chrome.
 */
export default function McpSettingsPanel({ t, hiddenTools = [], onOpenSettings }) {
  const [apps, setApps] = useState([]);
  const [servers, setServers] = useState([]);
  const [scopedServers, setScopedServers] = useState([]);
  const [unmanaged, setUnmanaged] = useState([]);
  const [projects, setProjects] = useState([]);
  const [peers, setPeers] = useState([]);
  const [device, setDevice] = useState("local");
  const [peerMode, setPeerMode] = useState("manifest");
  const [readOnly, setReadOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState("all");
  const [projectFilter, setProjectFilter] = useState("all");
  const [expandedProjects, setExpandedProjects] = useState(null); // null => auto expand <= 3 projects
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [connectivity, setConnectivity] = useState({});
  const [note, setNote] = useState(null);
  const [error, setError] = useState(null);
  const [editor, setEditor] = useState(null); // null | { mode: 'add'|'edit', form }

  const applyPayload = useCallback((payload) => {
    setApps(payload.apps || []);
    setServers(payload.servers || []);
    setScopedServers(payload.scopedServers || []);
    setUnmanaged(payload.unmanaged || []);
    setProjects(payload.projects || []);
    setReadOnly(payload.readOnly === true);
  }, []);

  const reload = useCallback(async () => {
    const peerPayload = await fetchHubPeers().catch(() => ({ peers: [] }));
    const peerList = peerPayload.peers || [];
    setPeers(peerList);

    if (device !== "local") {
      const peerMeta = peerList.find((p) => p.device === device);
      const effectiveMode =
        peerMode === "manifest" && peerMeta && !peerMeta.hasManifest && peerMeta.hasLive
          ? "live"
          : peerMode;
      if (effectiveMode !== peerMode) setPeerMode(effectiveMode);
      if (peerMeta && effectiveMode === "manifest" && !peerMeta.hasManifest) {
        applyPayload({ apps: [], servers: [], scopedServers: [], unmanaged: [], projects: [], readOnly: true });
        return null;
      }
      if (peerMeta && effectiveMode === "live" && !peerMeta.hasLive) {
        applyPayload({ apps: [], servers: [], scopedServers: [], unmanaged: [], projects: [], readOnly: true });
        return null;
      }
      const payload = await fetchMcpHub({ device, mode: effectiveMode });
      applyPayload({
        ...payload,
        readOnly: effectiveMode === "manifest" || payload.readOnly === true,
      });
      return payload;
    }

    const payload = await fetchMcpHub({ device: "local" });
    applyPayload({ ...payload, readOnly: payload.readOnly === true });
    return payload;
  }, [applyPayload, device, peerMode]);

  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const hubQuery = useQuery({
    queryKey: ["mcp", device, peerMode],
    queryFn: () => reloadRef.current(),
  });
  useEffect(() => {
    if (hubQuery.error) setError(hubQuery.error.message || String(hubQuery.error));
  }, [hubQuery.error]);

  const visibilityDevice = device === "local" ? "local" : device;

  const visibleApps = useMemo(
    () => (apps || []).filter((a) => a?.id && !isToolHidden(hiddenTools, visibilityDevice, a.id)),
    [apps, hiddenTools, visibilityDevice]
  );

  const globalRows = useMemo(
    () => (servers || []).map((s) => ({ ...s, scope: "global", readOnly: false })),
    [servers]
  );

  const projectRows = useMemo(
    () =>
      (scopedServers || [])
        .filter((s) => s.scope === "project" && !s.readOnly)
        .filter((s) => !(s.appId && isToolHidden(hiddenTools, visibilityDevice, s.appId))),
    [scopedServers, hiddenTools, visibilityDevice]
  );

  const matrixRows = useMemo(
    () => [...globalRows, ...projectRows],
    [globalRows, projectRows]
  );

  const pluginRows = useMemo(
    () =>
      (scopedServers || [])
        .filter((s) => s.scope !== "project" || s.readOnly)
        .filter((s) => !(s.appId && isToolHidden(hiddenTools, visibilityDevice, s.appId))),
    [scopedServers, hiddenTools, visibilityDevice]
  );

  const matchesSearch = useCallback(
    (s) => {
      const q = query.trim().toLowerCase();
      if (!q) return true;
      const hay = `${s.id} ${s.name || ""} ${s.projectName || ""} ${s.projectPath || ""} ${s.sourceLabel || ""} ${s.appId || ""} ${serverSummary(s)}`.toLowerCase();
      return hay.includes(q);
    },
    [query]
  );

  const globalFiltered = useMemo(
    () => globalRows.filter(matchesSearch),
    [globalRows, matchesSearch]
  );

  const groupByProject = useCallback((rows) => {
    const map = new Map();
    for (const s of rows) {
      const pKey = s.projectPath || s.projectName || "__unknown__";
      if (!map.has(pKey)) {
        map.set(pKey, {
          projectPath: pKey,
          projectName: s.projectName || pKey,
          items: [],
        });
      }
      map.get(pKey).items.push(s);
    }
    return [...map.values()].sort((a, b) => a.projectName.localeCompare(b.projectName));
  }, []);

  const allProjectGroups = useMemo(() => groupByProject(projectRows), [projectRows, groupByProject]);

  const visibleProjectGroups = useMemo(() => {
    const matched = projectRows.filter(matchesSearch);
    const grouped = groupByProject(matched);
    if (projectFilter === "all") return grouped;
    return grouped.filter((g) => g.projectPath === projectFilter);
  }, [projectRows, matchesSearch, groupByProject, projectFilter]);

  const filteredScoped = useMemo(
    () => pluginRows.filter(matchesSearch),
    [pluginRows, matchesSearch]
  );

  const effectiveExpandedProjects = useMemo(() => {
    if (expandedProjects !== null) return expandedProjects;
    const auto = new Set();
    for (const g of visibleProjectGroups.slice(0, 3)) {
      auto.add(g.projectPath);
    }
    return auto;
  }, [expandedProjects, visibleProjectGroups]);

  const toggleProjectGroup = useCallback(
    (projectPath) => {
      setExpandedProjects((prev) => {
        const base = prev !== null ? new Set(prev) : new Set(effectiveExpandedProjects);
        if (base.has(projectPath)) base.delete(projectPath);
        else base.add(projectPath);
        return base;
      });
    },
    [effectiveExpandedProjects]
  );

  const run = async (fn, okKey) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const out = await fn();
      if (out?.servers) {
        applyPayload({ ...out, readOnly: false });
      } else {
        await reload();
      }
      if (okKey) setNote(t(okKey));
      return out;
    } catch (e) {
      setError(e?.message || String(e));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const runConnectivityCheck = async (id = null) => {
    if (readOnly) return;
    setChecking(true);
    setError(null);
    setNote(null);
    try {
      const out = await checkMcpConnectivity(id, { device });
      setConnectivity((prev) => (id ? { ...prev, ...(out.results || {}) } : out.results || {}));
      setNote(t("mcpCheckDone"));
    } catch (e) {
      setError(e?.message || String(e));
    } finally {
      setChecking(false);
    }
  };

  const toggleApp = async (server, appId, checked) => {
    if (readOnly) return;
    const next = {
      ...server,
      apps: { ...server.apps, [appId]: checked },
    };
    if (server.scope === "project") {
      setScopedServers((prev) =>
        prev.map((s) => (s.scopedId === server.scopedId ? next : s))
      );
    } else {
      setServers((prev) => prev.map((s) => (s.id === server.id ? next : s)));
    }
    try {
      await run(() => saveMcpServer(next, { device }), "mcpSaved");
    } catch {
      await reload().catch(() => {});
    }
  };

  const openAdd = (presetScope = "global", presetPath = null, presetName = null) => {
    if (readOnly) return;
    const appsMap = {};
    for (const a of apps) appsMap[a.id] = false;
    const base = emptyForm(projects);
    if (presetScope === "project") {
      base.scope = "project";
      if (presetPath) {
        base.projectPath = presetPath;
        base.projectName = presetName || presetPath;
      }
    }
    setEditor({ mode: "add", form: { ...base, apps: appsMap } });
  };

  const openEdit = (server) => {
    if (readOnly) return;
    setEditor({ mode: "edit", form: formFromServer(server) });
  };

  const saveEditor = async () => {
    if (!editor) return;
    const payload = buildPayload(editor.form, apps);
    if (!payload.id) {
      setError(t("mcpIdRequired"));
      return;
    }
    if (payload.server.type === "stdio" && !payload.server.command) {
      setError(t("mcpCommandRequired"));
      return;
    }
    if ((payload.server.type === "http" || payload.server.type === "sse") && !payload.server.url) {
      setError(t("mcpUrlRequired"));
      return;
    }
    await run(() => saveMcpServer(payload, { device }), "mcpSaved");
    setEditor(null);
  };

  const onDelete = async (server) => {
    if (!window.confirm(t("mcpDeleteConfirm").replace("{id}", server.id))) return;
    await run(
      () =>
        deleteMcpServer(server.id, {
          scope: server.scope || "global",
          projectPath: server.projectPath || null,
          device,
        }),
      "mcpDeleted"
    );
  };

  return (
    <TooltipProvider delayDuration={180}>
    <div className="flex flex-col gap-4 pb-8">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <CardTitle>{t("mcpTitle")}</CardTitle>
              <CardDescription className="mt-1">{t("mcpSubtitle")}</CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="gap-1.5"
                disabled={busy || checking || readOnly || (matrixRows.length === 0 && scopedServers.length === 0)}
                onClick={() => runConnectivityCheck(null)}
              >
                <Activity className={cn("h-3.5 w-3.5", checking && "icon-spin")} aria-hidden />
                {checking ? t("mcpChecking") : t("mcpCheckConnectivity")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="gap-1.5"
                disabled={busy || readOnly}
                onClick={() => run(() => importMcpFromApps(null, { device }), "mcpImported")}
              >
                <Download className="h-3.5 w-3.5" aria-hidden />
                {t("mcpImport")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="gap-1.5"
                disabled={busy || readOnly}
                onClick={() => run(() => applyMcpMatrix({ device }), "mcpApplied")}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                {t("mcpApply")}
              </Button>
              <Button
                type="button"
                size="sm"
                className="gap-1.5"
                disabled={busy || readOnly}
                onClick={() => openAdd(scopeFilter === "project" ? "project" : "global")}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden />
                {t("mcpAdd")}
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent className="flex flex-col gap-3">
          <HubDeviceBar
            t={t}
            device={device}
            mode={peerMode}
            peers={peers}
            busy={busy}
            readOnly={readOnly}
            onOpenSettings={onOpenSettings}
            onDeviceChange={(next) => {
              setDevice(next);
              setProjectFilter("all");
              setExpandedProjects(null);
              setError(null);
              setNote(null);
              if (next !== "local") {
                const peerMeta = peers.find((p) => p.device === next);
                setPeerMode(peerMeta && peerMeta.hasLive ? "live" : "manifest");
              }
            }}
            onModeChange={setPeerMode}
            onSyncManifests={() => run(() => syncConfigManifest(), "hubManifestsSynced")}
            onApplyManifest={() => run(() => applyConfigManifest(device), "hubManifestApplied")}
          />

          <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative w-full sm:w-64">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("mcpSearchPlaceholder")}
                  className="pl-8"
                  aria-label={t("mcpSearchPlaceholder")}
                />
              </div>
              <HubScopeTabs
                value={scopeFilter}
                onChange={setScopeFilter}
                tabs={[
                  { value: "all", label: t("hubScopeAll"), count: globalRows.length + projectRows.length + pluginRows.length },
                  { value: "global", label: t("hubScopeGlobal"), count: globalRows.length },
                  { value: "project", label: t("hubScopeProject"), count: projectRows.length },
                  ...(pluginRows.length > 0
                    ? [{ value: "plugin", label: t("hubScopePlugin"), count: pluginRows.length }]
                    : []),
                ]}
              />
            </div>
            <span className="t-caption">{t("mcpOverwriteHint")}</span>
          </div>

          {!readOnly && unmanaged.length > 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-secondary/50 px-3.5 py-2 text-xs">
              <span className="text-foreground/90">
                {t("mcpUnmanagedHint")
                  .replace("{n}", String(unmanaged.length))
                  .replace("{ids}", unmanaged.slice(0, 4).map((u) => u.id).join(", "))}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => run(() => importMcpFromApps(null, { device }), "mcpImported")}
              >
                {t("mcpUnmanagedImport")}
              </Button>
            </div>
          ) : null}

          {(() => {
            const renderMatrix = (rows, emptyLabel, hideTopBorder = false) => {
              const colCounts = {};
              for (const a of visibleApps) colCounts[a.id] = 0;
              for (const srv of rows) {
                for (const a of visibleApps) {
                  if (srv.apps?.[a.id] === true) colCounts[a.id] += 1;
                }
              }
              return (
                <div
                  className={cn(
                    "max-w-full overflow-auto thin-scroll bg-card",
                    hideTopBorder ? "border-t border-border/70" : "rounded-lg border border-border"
                  )}
                  role="region"
                  aria-label={t("mcpMatrixLabel")}
                  tabIndex={0}
                >
                  <table className="w-full caption-bottom border-separate border-spacing-0 text-sm">
                    <thead className="sticky top-0 z-[2]">
                      <tr className="border-b border-border bg-secondary/95 backdrop-blur-sm">
                        <th
                          scope="col"
                          className="sticky left-0 z-[3] min-w-[16rem] bg-secondary/95 px-4 py-2 text-left text-xs font-medium text-muted-foreground"
                        >
                          {t("mcpColServer")}
                        </th>
                        {visibleApps.map((a) => (
                          <th
                            key={a.id}
                            scope="col"
                            className="min-w-[4.25rem] px-2.5 py-2 text-center text-xs font-medium text-muted-foreground"
                            title={a.livePath || a.label}
                          >
                            <div className="inline-flex flex-col items-center justify-center gap-1">
                              <span className={cn("inline-flex items-center justify-center", !a.present && "opacity-55")}>
                                <ProviderMark tool={a.id} label={a.label} size={15} title={a.label} />
                              </span>
                              <span className="num text-[11px] font-medium leading-none text-muted-foreground">
                                {colCounts[a.id] ?? 0}
                              </span>
                            </div>
                          </th>
                        ))}
                        <th
                          scope="col"
                          className="min-w-[5.5rem] px-3 py-2 text-right text-xs font-medium text-muted-foreground"
                        >
                          {t("mcpColActions")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.length === 0 ? (
                        <tr>
                          <td colSpan={2 + visibleApps.length} className="p-4 text-xs text-muted-foreground">
                            {emptyLabel}
                          </td>
                        </tr>
                      ) : (
                        rows.map((server) => {
                          const enabledAny = visibleApps.some((a) => server.apps?.[a.id] === true);
                          const check = connectivity[server.scopedId || server.id];
                          const dotColor = check
                            ? check.ok
                              ? "bg-success"
                              : "bg-destructive"
                            : enabledAny
                              ? "bg-success"
                              : "bg-muted-foreground/45";
                          return (
                            <tr
                              key={server.scopedId || `${server.scope || "global"}:${server.id}`}
                              className="border-b border-border/70 transition-colors hover:bg-secondary/35"
                            >
                              <th
                                scope="row"
                                className={cn(
                                  "sticky left-0 z-[1] max-w-[24rem] bg-card px-4 py-2.5 text-left font-normal",
                                  "shadow-[1px_0_0_0_hsl(var(--border)/0.7)]"
                                )}
                              >
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <div tabIndex={0} className="cursor-default rounded outline-none focus-visible:ring-1 focus-visible:ring-ring">
                                      <div className="flex flex-wrap items-center gap-2">
                                        <span className={cn("h-2 w-2 shrink-0 rounded-full", dotColor)} aria-hidden />
                                        <span className="truncate text-sm font-medium text-foreground">
                                          {server.name || server.id}
                                        </span>
                                        {!enabledAny ? (
                                          <Badge variant="secondary">{t("mcpStatusDisabled")}</Badge>
                                        ) : null}
                                        {check ? (
                                          <Badge variant={check.ok ? (check.detail === "http_auth_required" ? "secondary" : "success") : "warn"}>
                                            {check.detail === "mcp_ready"
                                              ? `${t("mcpStatusMcpReady")}${check.latencyMs ? ` ${check.latencyMs}ms` : ""}`
                                              : check.detail === "http_auth_required"
                                                ? `${t("mcpStatusAuthRequired")} (${check.status})`
                                                : check.type === "stdio"
                                                  ? check.ok
                                                    ? t("mcpStatusCmdOk")
                                                    : t("mcpStatusCmdMissing")
                                                  : check.ok
                                                    ? `${t("mcpStatusOk")}${check.latencyMs ? ` ${check.latencyMs}ms` : ""}`
                                                    : `${t("mcpStatusFail")}${check.detail ? ` (${check.detail})` : ""}`}
                                          </Badge>
                                        ) : null}
                                      </div>
                                      <div className="mt-1 truncate pl-4 font-mono text-xs text-muted-foreground">
                                        {serverSummary(server)}
                                      </div>
                                    </div>
                                  </TooltipTrigger>
                                  <TooltipContent
                                    side="bottom"
                                    align="start"
                                    sideOffset={6}
                                    className="max-w-sm border border-border bg-popover px-3.5 py-3 text-left text-xs text-popover-foreground shadow-lg"
                                  >
                                    <McpDetailCard server={server} check={check} visibleApps={visibleApps} t={t} />
                                  </TooltipContent>
                                </Tooltip>
                              </th>
                              {visibleApps.map((a) => (
                                <td key={a.id} className="px-2.5 py-2.5 text-center align-middle">
                                  <Switch
                                    checked={server.apps?.[a.id] === true}
                                    disabled={busy || readOnly || (server.scope !== "project" && !a.present)}
                                    onCheckedChange={(v) => toggleApp(server, a.id, v)}
                                    aria-label={`${server.id} → ${a.label}`}
                                  />
                                </td>
                              ))}
                              <td className="px-3 py-2.5 text-right align-middle">
                                {readOnly ? (
                                  <span className="text-xs text-muted-foreground">—</span>
                                ) : (
                                  <div className="inline-flex items-center justify-end gap-1">
                                    <Button
                                      type="button"
                                      size="icon"
                                      variant="ghost"
                                      className="h-8 w-8"
                                      disabled={busy}
                                      onClick={() => openEdit(server)}
                                      aria-label={`${t("mcpEdit")} ${server.id}`}
                                      title={t("mcpEdit")}
                                    >
                                      <Pencil className="h-3.5 w-3.5" aria-hidden />
                                    </Button>
                                    <Button
                                      type="button"
                                      size="icon"
                                      variant="ghost"
                                      className="h-8 w-8 text-destructive hover:text-destructive"
                                      disabled={busy}
                                      onClick={() => onDelete(server)}
                                      aria-label={`${t("mcpDelete")} ${server.id}`}
                                      title={t("mcpDelete")}
                                    >
                                      <Trash2 className="h-3.5 w-3.5" aria-hidden />
                                    </Button>
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              );
            };

            return (
              <div className="flex flex-col gap-4">
                {scopeFilter === "all" || scopeFilter === "global" ? (
                  <HubGlobalSection
                    title={t("hubSectionGlobalMcp")}
                    subtitle={t("hubSectionGlobalMcpDesc")}
                    count={globalFiltered.length}
                    badgeLabel={t("hubGlobalBadge")}
                    addLabel={t("hubAddGlobal")}
                    onAdd={() => openAdd("global")}
                    readOnly={readOnly}
                    busy={busy}
                  >
                    {renderMatrix(globalFiltered, t("mcpEmpty"), true)}
                  </HubGlobalSection>
                ) : null}

                {scopeFilter === "all" || scopeFilter === "project" ? (
                  <HubProjectSection
                    t={t}
                    title={t("hubSectionProjectMcp")}
                    groups={visibleProjectGroups}
                    allGroups={allProjectGroups}
                    totalItems={projectRows.length}
                    projectFilter={projectFilter}
                    onProjectFilterChange={setProjectFilter}
                    expandedProjects={effectiveExpandedProjects}
                    onToggleProject={toggleProjectGroup}
                    onExpandAll={() => setExpandedProjects(new Set(allProjectGroups.map((g) => g.projectPath)))}
                    onCollapseAll={() => setExpandedProjects(new Set())}
                    forceExpanded={query.trim().length > 0 || projectFilter !== "all"}
                    onAddProject={() => openAdd("project")}
                    onAddToProject={(projPath, projName) => openAdd("project", projPath, projName)}
                    emptyText={t("hubProjectMcpEmpty")}
                    addProjectLabel={t("hubAddProject")}
                    readOnly={readOnly}
                    busy={busy}
                    renderGroupContent={(group) => renderMatrix(group.items, t("mcpEmpty"), true)}
                  />
                ) : null}

                {(scopeFilter === "all" || scopeFilter === "plugin") && filteredScoped.length > 0 ? (
                  <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/20 p-3">
                    <div className="flex items-center justify-between gap-2 px-1">
                      <span className="text-sm font-medium text-foreground">{t("mcpScopedTitle")}</span>
                      <span className="t-caption num">{filteredScoped.length}</span>
                    </div>
                    <div className="divide-y divide-border/70 rounded-md border border-border bg-card">
                      {filteredScoped.map((srv) => {
                        const scCheck = connectivity[srv.scopedId || srv.id];
                        return (
                          <div
                            key={srv.scopedId || `${srv.scope}:${srv.id}`}
                            className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                          >
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <div tabIndex={0} className="min-w-0 flex-1 cursor-default rounded outline-none focus-visible:ring-1 focus-visible:ring-ring">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span className="truncate text-sm font-medium text-foreground">{srv.name || srv.id}</span>
                                    <Badge variant="secondary">
                                      {t("hubPluginTag")}: {srv.sourceLabel || ""}
                                    </Badge>
                                    <Badge variant="outline">{srv.appId}</Badge>
                                    {srv.enabled === false ? (
                                      <Badge variant="secondary">{t("mcpStatusDisabled")}</Badge>
                                    ) : null}
                                    {scCheck ? (
                                      <Badge variant={scCheck.ok ? "success" : "warn"}>
                                        {scCheck.detail === "mcp_ready"
                                          ? `${t("mcpStatusMcpReady")}${scCheck.latencyMs ? ` ${scCheck.latencyMs}ms` : ""}`
                                          : scCheck.detail || (scCheck.ok ? t("mcpStatusOk") : t("mcpStatusFail"))}
                                      </Badge>
                                    ) : null}
                                  </div>
                                  <div className="mt-1 truncate font-mono text-xs text-muted-foreground">
                                    {serverSummary(srv)}
                                  </div>
                                </div>
                              </TooltipTrigger>
                              <TooltipContent
                                side="bottom"
                                align="start"
                                sideOffset={6}
                                className="max-w-sm border border-border bg-popover px-3.5 py-3 text-left text-xs text-popover-foreground shadow-lg"
                              >
                                <McpDetailCard server={srv} check={scCheck} visibleApps={visibleApps} t={t} />
                              </TooltipContent>
                            </Tooltip>
                            {!readOnly ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={busy}
                                onClick={() =>
                                  run(
                                    () =>
                                      saveMcpServer(
                                        {
                                          id: srv.id,
                                          name: srv.name || srv.id,
                                          server: srv.server,
                                          apps: srv.apps || { [srv.appId]: true },
                                        },
                                        { apply: false, device }
                                      ),
                                    "mcpImported"
                                  )
                                }
                              >
                                {t("hubPromoteGlobal")}
                              </Button>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })()}

          {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
        </CardContent>
      </Card>

      <Dialog open={!!editor} onOpenChange={(open) => !open && setEditor(null)}>
        <DialogContent className="w-[min(32rem,calc(100vw-2rem))]" closeLabel={t("cancel")}>
          <DialogHeader>
            <DialogTitle>{editor?.mode === "edit" ? t("mcpEditTitle") : t("mcpAddTitle")}</DialogTitle>
            <DialogDescription>{t("mcpEditorHint")}</DialogDescription>
          </DialogHeader>
          {editor ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-secondary/40 px-3 py-2 text-xs">
                <span className="text-muted-foreground">{t("hubScopeLabel")}</span>
                {editor.mode === "edit" ? (
                  <Badge variant={editor.form.scope === "project" ? "default" : "secondary"}>
                    {editor.form.scope === "project"
                      ? `${t("hubProjectTag")} · ${editor.form.projectName || editor.form.projectPath}`
                      : t("hubGlobalBadge")}
                  </Badge>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <Select
                      value={editor.form.scope}
                      onValueChange={(nextScope) =>
                        setEditor((prev) =>
                          prev
                            ? {
                                ...prev,
                                form: {
                                  ...prev.form,
                                  scope: nextScope,
                                  projectPath:
                                    nextScope === "project"
                                      ? prev.form.projectPath || projects[0]?.path || ""
                                      : "",
                                  projectName:
                                    nextScope === "project"
                                      ? prev.form.projectName || projects[0]?.name || ""
                                      : "",
                                },
                              }
                            : prev
                        )
                      }
                    >
                      <SelectTrigger className="h-8 w-32 text-xs" aria-label={t("hubScopeLabel")}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="global">{t("hubScopeGlobal")}</SelectItem>
                        {projects.length > 0 ? (
                          <SelectItem value="project">{t("hubScopeProject")}</SelectItem>
                        ) : null}
                      </SelectContent>
                    </Select>
                    {editor.form.scope === "project" && projects.length > 0 ? (
                      <Select
                        value={editor.form.projectPath}
                        onValueChange={(nextPath) => {
                          const p = projects.find((x) => x.path === nextPath);
                          setEditor((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  form: {
                                    ...prev.form,
                                    projectPath: nextPath,
                                    projectName: p?.name || "",
                                  },
                                }
                              : prev
                          );
                        }}
                      >
                        <SelectTrigger className="h-8 w-52 text-xs" aria-label={t("hubFieldProject")}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {projects.map((p) => (
                            <SelectItem key={p.path} value={p.path}>
                              {p.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : null}
                  </div>
                )}
              </div>
              <label className="flex flex-col gap-1 text-sm">
                <span>{t("mcpFieldId")}</span>
                <Input
                  value={editor.form.id}
                  disabled={editor.mode === "edit"}
                  onChange={(e) =>
                    setEditor((prev) =>
                      prev ? { ...prev, form: { ...prev.form, id: e.target.value } } : prev
                    )
                  }
                />
              </label>
              <label className="flex flex-col gap-1 text-sm">
                <span>{t("mcpFieldName")}</span>
                <Input
                  value={editor.form.name}
                  onChange={(e) =>
                    setEditor((prev) =>
                      prev ? { ...prev, form: { ...prev.form, name: e.target.value } } : prev
                    )
                  }
                />
              </label>
              <div className="flex flex-col gap-1 text-sm">
                <span>{t("mcpFieldType")}</span>
                <Select
                  value={editor.form.type}
                  onValueChange={(nextType) =>
                    setEditor((prev) =>
                      prev ? { ...prev, form: { ...prev.form, type: nextType } } : prev
                    )
                  }
                >
                  <SelectTrigger className="h-9 text-sm" aria-label={t("mcpFieldType")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="stdio">stdio</SelectItem>
                    <SelectItem value="http">http</SelectItem>
                    <SelectItem value="sse">sse</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {editor.form.type === "stdio" ? (
                <>
                  <label className="flex flex-col gap-1 text-sm">
                    <span>{t("mcpFieldCommand")}</span>
                    <Input
                      value={editor.form.command}
                      onChange={(e) =>
                        setEditor((prev) =>
                          prev ? { ...prev, form: { ...prev.form, command: e.target.value } } : prev
                        )
                      }
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span>{t("mcpFieldArgs")}</span>
                    <Input
                      value={editor.form.argsText}
                      onChange={(e) =>
                        setEditor((prev) =>
                          prev ? { ...prev, form: { ...prev.form, argsText: e.target.value } } : prev
                        )
                      }
                    />
                  </label>
                </>
              ) : (
                <label className="flex flex-col gap-1 text-sm">
                  <span>{t("mcpFieldUrl")}</span>
                  <Input
                    value={editor.form.url}
                    onChange={(e) =>
                      setEditor((prev) =>
                        prev ? { ...prev, form: { ...prev.form, url: e.target.value } } : prev
                      )
                    }
                  />
                </label>
              )}
              <fieldset className="flex flex-col gap-2">
                <legend className="text-sm font-medium">{t("mcpFieldApps")}</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {visibleApps.map((a) => (
                    <label
                      key={a.id}
                      className="flex items-center justify-between gap-2 rounded-md border border-border/70 px-2 py-1.5 text-sm"
                    >
                      <span className={cn("inline-flex items-center gap-1.5", !a.present && "text-muted-foreground")}>
                        <ProviderMark tool={a.id} label={a.label} size={14} />
                        {a.label}
                      </span>
                      <Switch
                        checked={editor.form.apps?.[a.id] === true}
                        disabled={editor.form.scope !== "project" && !a.present}
                        onCheckedChange={(v) =>
                          setEditor((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  form: {
                                    ...prev.form,
                                    apps: { ...prev.form.apps, [a.id]: v },
                                  },
                                }
                              : prev
                          )
                        }
                      />
                    </label>
                  ))}
                </div>
              </fieldset>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditor(null)}>
              {t("cancel")}
            </Button>
            <Button type="button" size="sm" disabled={busy} onClick={saveEditor}>
              {t("save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </TooltipProvider>
  );
}
