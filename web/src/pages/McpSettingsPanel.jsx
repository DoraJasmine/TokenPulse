import React, { useCallback, useEffect, useMemo, useState } from "react";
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
import { Switch } from "@/components/ui/switch";
import HubDeviceBar from "@/components/HubDeviceBar";
import { ProviderMark } from "@/components/usage/ProviderMark";
import {
  applyConfigManifest,
  applyMcpMatrix,
  deleteMcpServer,
  fetchHubPeers,
  fetchMcpHub,
  importMcpFromApps,
  saveMcpServer,
  syncConfigManifest,
} from "@/lib/backend";
import { isToolHidden } from "@/lib/tool-visibility";
import { cn } from "@/lib/utils";
const emptyForm = () => ({
  id: "",
  name: "",
  type: "stdio",
  command: "",
  argsText: "",
  url: "",
  apps: {},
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
    apps: { ...(server.apps || {}) },
  };
}

function buildPayload(form, appsMeta) {
  const apps = {};
  for (const a of appsMeta) apps[a.id] = form.apps?.[a.id] === true;
  const server =
    form.type === "stdio"
      ? {
          type: "stdio",
          command: form.command.trim(),
          args: form.argsText
            .trim()
            .split(/\s+/)
            .filter(Boolean),
        }
      : {
          type: form.type,
          url: form.url.trim(),
        };
  return {
    id: form.id.trim(),
    name: (form.name || form.id).trim(),
    server,
    apps,
  };
}

/**
 * MCP enable matrix — CC Switch-style multi-app toggles, DoraMonitor chrome.
 * Table scrolls horizontally on narrow viewports (modern-web-guidance responsive-table).
 */
export default function McpSettingsPanel({ t, hiddenTools = [] }) {
  const [apps, setApps] = useState([]);
  const [servers, setServers] = useState([]);
  const [peers, setPeers] = useState([]);
  const [device, setDevice] = useState("local");
  const [peerMode, setPeerMode] = useState("manifest");
  const [readOnly, setReadOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [error, setError] = useState(null);
  const [editor, setEditor] = useState(null); // null | { mode: 'add'|'edit', form }

  const reload = useCallback(async () => {
    const [payload, peerPayload] = await Promise.all([
      fetchMcpHub({
        device,
        mode: device === "local" ? null : peerMode,
      }),
      fetchHubPeers().catch(() => ({ peers: [] })),
    ]);
    setApps(payload.apps || []);
    setServers(payload.servers || []);
    setReadOnly(payload.readOnly === true || device !== "local");
    setPeers(peerPayload.peers || []);
    return payload;
  }, [device, peerMode]);

  useEffect(() => {
    let alive = true;
    reload().catch((e) => {
      if (alive) setError(e?.message || String(e));
    });
    return () => {
      alive = false;
    };
  }, [reload]);

  const visibleApps = useMemo(() => {
    const visibilityDevice = device === "local" ? "local" : device;
    return (apps || []).filter((a) => a?.id && !isToolHidden(hiddenTools, visibilityDevice, a.id));
  }, [apps, device, hiddenTools]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return servers;
    return servers.filter((s) => {
      const hay = `${s.id} ${s.name || ""} ${serverSummary(s)}`.toLowerCase();
      return hay.includes(q);
    });
  }, [servers, query]);

  const run = async (fn, okKey) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const out = await fn();
      if (out?.servers) {
        setApps(out.apps || apps);
        setServers(out.servers);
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

  const toggleApp = async (server, appId, checked) => {
    if (readOnly) return;
    const next = {
      ...server,
      apps: { ...server.apps, [appId]: checked },
    };
    setServers((prev) => prev.map((s) => (s.id === server.id ? next : s)));
    try {
      await run(() => saveMcpServer(next), "mcpSaved");
    } catch {
      await reload().catch(() => {});
    }
  };

  const openAdd = () => {
    if (readOnly) return;
    const appsMap = {};
    for (const a of apps) appsMap[a.id] = false;
    setEditor({ mode: "add", form: { ...emptyForm(), apps: appsMap } });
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
    await run(() => saveMcpServer(payload), "mcpSaved");
    setEditor(null);
  };

  const onDelete = async (server) => {
    if (!window.confirm(t("mcpDeleteConfirm").replace("{id}", server.id))) return;
    await run(() => deleteMcpServer(server.id), "mcpDeleted");
  };

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle>{t("mcpTitle")}</CardTitle>
          <CardDescription>{t("mcpSubtitle")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <HubDeviceBar
            t={t}
            device={device}
            mode={peerMode}
            peers={peers}
            busy={busy}
            readOnly={readOnly}
            onDeviceChange={(next) => {
              setDevice(next);
              setError(null);
              if (next !== "local") setPeerMode("manifest");
            }}
            onModeChange={setPeerMode}
            onSyncManifests={() => run(() => syncConfigManifest(), "hubManifestsSynced")}
            onApplyManifest={() => {
              if (!window.confirm(t("hubApplyManifestConfirm").replace("{device}", device))) return;
              return run(() => applyConfigManifest(device), "hubManifestApplied");
            }}
          />
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("mcpSearchPlaceholder")}
              className="sm:max-w-xs"
              aria-label={t("mcpSearchPlaceholder")}
            />
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || readOnly}
                onClick={() => run(() => importMcpFromApps(), "mcpImported")}
              >
                {t("mcpImport")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy || readOnly}
                onClick={() => run(() => applyMcpMatrix(), "mcpApplied")}
              >
                {t("mcpApply")}
              </Button>
              <Button type="button" size="sm" disabled={busy || readOnly} onClick={openAdd}>
                {t("mcpAdd")}
              </Button>
            </div>
          </div>

          <div
            className="max-w-full overflow-auto thin-scroll rounded-md border border-border"
            role="region"
            aria-label={t("mcpMatrixLabel")}
            tabIndex={0}
          >
            <table className="w-full caption-bottom border-separate border-spacing-0 text-sm">
              <thead className="sticky top-0 z-[2]">
                <tr className="border-b border-border bg-secondary/95 backdrop-blur-sm">
                  <th
                    scope="col"
                    className="sticky left-0 z-[3] h-10 min-w-[9rem] bg-secondary/95 px-3 text-left text-xs font-medium text-muted-foreground backdrop-blur-sm"
                  >
                    {t("mcpColServer")}
                  </th>
                  <th scope="col" className="h-10 min-w-[12rem] px-3 text-left text-xs font-medium text-muted-foreground">
                    {t("mcpColTransport")}
                  </th>
                  {visibleApps.map((a) => (
                    <th
                      key={a.id}
                      scope="col"
                      className="h-10 min-w-[5.5rem] px-3 text-center text-xs font-medium text-muted-foreground"
                    >
                      <span
                        className={cn(
                          "inline-flex items-center justify-center gap-1",
                          !a.present && "text-muted-foreground/70"
                        )}
                        title={a.livePath || a.label}
                      >
                        <ProviderMark tool={a.id} label={a.label} size={14} />
                        <span className="sr-only sm:not-sr-only sm:inline">{a.label}</span>
                      </span>
                    </th>
                  ))}
                  <th scope="col" className="h-10 min-w-[7rem] px-3 text-left text-xs font-medium text-muted-foreground">
                    {t("mcpColActions")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={3 + visibleApps.length} className="p-3 text-muted-foreground">
                      {t("mcpEmpty")}
                    </td>
                  </tr>
                ) : (
                  filtered.map((server) => (
                    <tr key={server.id} className="border-b border-border/70 hover:bg-secondary/40">
                      <th
                        scope="row"
                        className={cn(
                          "sticky left-0 z-[1] bg-card px-3 py-3 text-left font-medium",
                          "shadow-[1px_0_0_0_hsl(var(--border)/0.7)]"
                        )}
                      >
                        <div className="truncate" title={server.id}>
                          {server.name || server.id}
                        </div>
                        {server.name && server.name !== server.id ? (
                          <div className="truncate text-[11px] font-normal text-muted-foreground">{server.id}</div>
                        ) : null}
                      </th>
                      <td className="p-3 align-middle">
                        <div
                          className="max-w-[16rem] truncate font-mono text-xs text-muted-foreground"
                          title={serverSummary(server)}
                        >
                          {serverSummary(server)}
                        </div>
                      </td>
                      {visibleApps.map((a) => (
                        <td key={a.id} className="p-3 text-center align-middle">
                          <Switch
                            checked={server.apps?.[a.id] === true}
                            disabled={busy || readOnly || !a.present}
                            onCheckedChange={(v) => toggleApp(server, a.id, v)}
                            aria-label={`${server.id} → ${a.label}`}
                          />
                        </td>
                      ))}
                      <td className="p-3 align-middle">
                        {readOnly ? (
                          <span className="text-xs text-muted-foreground">—</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => openEdit(server)}>
                              {t("mcpEdit")}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="text-destructive"
                              disabled={busy}
                              onClick={() => onDelete(server)}
                            >
                              {t("mcpDelete")}
                            </Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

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
              <label className="flex flex-col gap-1 text-sm">
                <span>{t("mcpFieldType")}</span>
                <select
                  className="h-9 rounded-md border border-input bg-background px-2 text-sm"
                  value={editor.form.type}
                  onChange={(e) =>
                    setEditor((prev) =>
                      prev ? { ...prev, form: { ...prev.form, type: e.target.value } } : prev
                    )
                  }
                >
                  <option value="stdio">stdio</option>
                  <option value="http">http</option>
                  <option value="sse">sse</option>
                </select>
              </label>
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
                    <label key={a.id} className="flex items-center justify-between gap-2 rounded-md border border-border/70 px-2 py-1.5 text-sm">
                      <span className={cn("inline-flex items-center gap-1.5", !a.present && "text-muted-foreground")}>
                        <ProviderMark tool={a.id} label={a.label} size={14} />
                        {a.label}
                      </span>
                      <Switch
                        checked={editor.form.apps?.[a.id] === true}
                        disabled={!a.present}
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
  );
}
