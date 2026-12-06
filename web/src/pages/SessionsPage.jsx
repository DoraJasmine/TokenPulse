import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ProviderMark } from "@/components/usage/ProviderMark";
import {
  fetchSessionPeers,
  fetchSessionPreview,
  fetchSessions,
  fetchSessionSources,
} from "@/lib/backend";
import { isToolHidden } from "@/lib/tool-visibility";
import { cn } from "@/lib/utils";

function formatWhen(iso, locale) {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  try {
    return new Date(ms).toLocaleString(locale === "zh" || locale === "zh-CN" ? "zh-CN" : "en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function readDetailQuery() {
  if (typeof window === "undefined") return null;
  const p = window.location.pathname || "";
  if (!p.startsWith("/sessions/detail")) return null;
  const qs = new URLSearchParams(window.location.search || "");
  const id = qs.get("id");
  const tool = qs.get("tool");
  if (!id || !tool) return null;
  return {
    id,
    tool,
    workspaceId: qs.get("workspace") || "",
    status: qs.get("status") || "active",
    device: qs.get("device") || "local",
    sourcePath: qs.get("sourcePath") || null,
    title: qs.get("title") || id,
  };
}

function writeDetailUrl(row, device) {
  if (typeof window === "undefined") return;
  const qs = new URLSearchParams();
  qs.set("tool", row.tool);
  qs.set("id", row.id);
  if (row.workspaceId) qs.set("workspace", row.workspaceId);
  if (row.status) qs.set("status", row.status);
  if (device && device !== "local") qs.set("device", device);
  if (row.sourcePath) qs.set("sourcePath", row.sourcePath);
  if (row.title) qs.set("title", row.title);
  window.history.replaceState({}, "", `/sessions/detail?${qs.toString()}`);
}

/**
 * ASV-style workspace → sessions list, with detail route and peer device switch.
 * Preview / detail text is plain text only (no HTML injection).
 */
export default function SessionsPage({ t, locale, settings, onBackToList }) {
  const hiddenTools = settings?.dashboard?.hiddenTools || [];
  const initialDetail = useMemo(() => readDetailQuery(), []);
  const [view, setView] = useState(initialDetail ? "detail" : "list");
  const [detailRow, setDetailRow] = useState(initialDetail);
  const [sources, setSources] = useState([]);
  const [peers, setPeers] = useState([]);
  const [workspaces, setWorkspaces] = useState([]);
  const [device, setDevice] = useState(initialDetail?.device || "local");
  const [tool, setTool] = useState("all");
  const [status, setStatus] = useState("active");
  const [workspaceId, setWorkspaceId] = useState(null);
  const [query, setQuery] = useState("");
  const [sessions, setSessions] = useState([]);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [error, setError] = useState(null);

  const visibilityDevice = device === "local" ? "local" : device;

  const visibleSources = useMemo(
    () => (sources || []).filter((s) => s?.id && !isToolHidden(hiddenTools, visibilityDevice, s.id)),
    [sources, hiddenTools, visibilityDevice]
  );

  const reload = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const [src, peerPayload, list] = await Promise.all([
        fetchSessionSources().catch(() => ({ sources: [] })),
        fetchSessionPeers().catch(() => ({ peers: [] })),
        fetchSessions(
          null,
          status,
          workspaceId || null,
          tool === "all" ? null : tool,
          device
        ),
      ]);
      setSources(src.sources || []);
      setPeers(peerPayload.peers || []);
      setWorkspaces(list.workspaces || []);
      setSessions(list.sessions || []);
    } catch (e) {
      setError(e?.message || String(e));
      setSessions([]);
      setWorkspaces([]);
    } finally {
      setBusy(false);
    }
  }, [status, tool, device, workspaceId]);

  useEffect(() => {
    if (view === "list") reload();
  }, [reload, view]);

  const loadDetail = useCallback(
    async (row, deviceOverride = device) => {
      setPreview(null);
      setPreviewBusy(true);
      setError(null);
      try {
        const out = await fetchSessionPreview(null, row.workspaceId, row.id, row.status, {
          tool: row.tool,
          sourcePath: row.sourcePath || null,
          device: deviceOverride,
        });
        setPreview(out);
      } catch (e) {
        setError(e?.message || String(e));
      } finally {
        setPreviewBusy(false);
      }
    },
    [device]
  );

  useEffect(() => {
    if (view === "detail" && detailRow) {
      loadDetail(detailRow, detailRow.device || device);
    }
  }, [view, detailRow, device, loadDetail]);

  const filteredSessions = useMemo(() => {
    let rows = sessions;
    if (workspaceId) {
      rows = rows.filter((s) => String(s.workspaceId || "") === String(workspaceId));
    }
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((s) => {
      const hay = `${s.title || ""} ${s.id} ${s.projectPath || ""} ${s.tool || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [sessions, query, workspaceId]);

  const filteredWorkspaces = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = workspaces || [];
    if (tool !== "all") list = list.filter((w) => w.tool === tool || !w.tool);
    if (!q) return list;
    return list.filter((w) => {
      const hay = `${w.name || ""} ${w.root || ""} ${w.id || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [workspaces, query, tool]);

  const openDetail = (row) => {
    setDetailRow(row);
    setView("detail");
    writeDetailUrl(row, device);
    loadDetail(row, device);
  };

  const backToList = () => {
    setView("list");
    setDetailRow(null);
    setPreview(null);
    if (typeof window !== "undefined") {
      window.history.replaceState({}, "", "/sessions");
    }
    onBackToList?.();
  };

  if (view === "detail" && detailRow) {
    return (
      <div className="flex flex-col gap-4 pb-8">
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" onClick={backToList}>
            {t("sessionsBack")}
          </Button>
          <div className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
            <ProviderMark tool={detailRow.tool} size={16} />
            <span>{detailRow.tool}</span>
            <span>·</span>
            <span className="text-foreground font-medium">{detailRow.title || detailRow.id}</span>
          </div>
        </div>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">{t("sessionsDetailTitle")}</CardTitle>
            <CardDescription>
              {[detailRow.projectPath, detailRow.workspaceId].filter(Boolean).join(" · ") ||
                t("sessionsPreviewHint")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {previewBusy ? (
              <p className="text-sm text-muted-foreground">{t("sessionsLoading")}</p>
            ) : error ? (
              <p className="text-sm text-destructive">{error}</p>
            ) : !preview ? (
              <p className="text-sm text-muted-foreground">{t("sessionsPreviewEmpty")}</p>
            ) : (
              <div className="flex max-h-[min(80vh,48rem)] flex-col gap-3 overflow-y-auto thin-scroll">
                {preview.truncated ? (
                  <p className="text-[11px] text-amber-700 dark:text-amber-400">
                    {t("sessionsPreviewTruncated")}
                  </p>
                ) : null}
                {(preview.messages || []).map((msg, i) => (
                  <div
                    key={`${msg.role}-${i}`}
                    className="rounded-md border border-border/70 bg-secondary/20 px-3 py-2"
                  >
                    <div className="mb-1 flex items-baseline justify-between gap-2 text-[11px] text-muted-foreground">
                      <span className="font-medium uppercase tracking-wide">{msg.role}</span>
                      <span>{formatWhen(msg.time, locale)}</span>
                    </div>
                    <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-foreground">
                      {msg.text}
                    </pre>
                  </div>
                ))}
                {(preview.messages || []).length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t("sessionsPreviewNoMessages")}</p>
                ) : null}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 pb-8 lg:flex-row lg:items-start">
      <Card className="min-w-0 w-full lg:max-w-xs lg:shrink-0">
        <CardHeader className="pb-2">
          <CardTitle className="text-base">{t("sessionsWorkspacesTitle")}</CardTitle>
          <CardDescription>{t("sessionsWorkspacesHint")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <button
            type="button"
            className={cn(
              "rounded-md border px-3 py-2 text-left text-sm transition-colors",
              !workspaceId ? "border-primary bg-primary/10" : "border-border hover:bg-secondary/50"
            )}
            onClick={() => setWorkspaceId(null)}
          >
            {t("sessionsWorkspaceAll")}
          </button>
          <div className="max-h-[min(60vh,28rem)] overflow-auto thin-scroll">
            <ul className="flex flex-col gap-1">
              {filteredWorkspaces.length === 0 ? (
                <li className="px-1 py-2 text-xs text-muted-foreground">{t("sessionsWorkspacesEmpty")}</li>
              ) : (
                filteredWorkspaces.map((w) => {
                  const active = String(workspaceId || "") === String(w.id);
                  return (
                    <li key={`${w.tool || ""}:${w.id}`}>
                      <button
                        type="button"
                        className={cn(
                          "flex w-full flex-col gap-0.5 rounded-md border px-3 py-2 text-left transition-colors",
                          active
                            ? "border-primary bg-primary/10"
                            : "border-transparent hover:border-border hover:bg-secondary/50"
                        )}
                        onClick={() => setWorkspaceId(w.id)}
                      >
                        <span className="truncate text-sm font-medium">{w.name || w.root || w.id}</span>
                        <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                          {w.tool ? <ProviderMark tool={w.tool} size={12} /> : null}
                          <span className="truncate">{w.root || w.id}</span>
                        </span>
                      </button>
                    </li>
                  );
                })
              )}
            </ul>
          </div>
        </CardContent>
      </Card>

      <div className="min-w-0 flex-1 flex flex-col gap-3">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle>{t("sessionsTitle")}</CardTitle>
            <CardDescription>{t("sessionsSubtitle")}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
              <Select value={device} onValueChange={setDevice}>
                <SelectTrigger className="w-full sm:w-44" aria-label={t("sessionsFilterDevice")}>
                  <SelectValue placeholder={t("sessionsFilterDevice")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="local">{t("sessionsDeviceLocal")}</SelectItem>
                  {peers.map((p) => (
                    <SelectItem key={p.device} value={p.device} disabled={!p.hasLive && !p.baseUrl}>
                      {p.device}
                      {!p.hasLive && !p.baseUrl ? ` (${t("sessionsPeerManifestOnly")})` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={tool} onValueChange={setTool}>
                <SelectTrigger className="w-full sm:w-44" aria-label={t("sessionsFilterTool")}>
                  <SelectValue placeholder={t("sessionsFilterTool")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t("sessionsToolAll")}</SelectItem>
                  {visibleSources.map((s) => (
                    <SelectItem key={s.id} value={s.id} disabled={!s.available}>
                      <span className="inline-flex items-center gap-1.5">
                        <ProviderMark tool={s.id} size={14} />
                        {s.label}
                        {!s.available ? ` (${t("sessionsUnavailable")})` : ""}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={status} onValueChange={setStatus}>
                <SelectTrigger className="w-full sm:w-36" aria-label={t("sessionsFilterStatus")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="active">{t("sessionsStatusActive")}</SelectItem>
                  <SelectItem value="archived">{t("sessionsStatusArchived")}</SelectItem>
                  <SelectItem value="all">{t("sessionsStatusAll")}</SelectItem>
                </SelectContent>
              </Select>
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t("sessionsSearchPlaceholder")}
                className="sm:max-w-xs"
                aria-label={t("sessionsSearchPlaceholder")}
              />
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={reload}>
                {busy ? t("sessionsLoading") : t("sessionsRefresh")}
              </Button>
            </div>

            {peers.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t("sessionsPeersEmptyHint")}</p>
            ) : null}

            <div
              className="max-h-[min(70vh,40rem)] overflow-auto thin-scroll rounded-md border border-border"
              role="region"
              aria-label={t("sessionsListLabel")}
              tabIndex={0}
            >
              <ul className="divide-y divide-border/70">
                {filteredSessions.length === 0 ? (
                  <li className="p-4 text-sm text-muted-foreground">{t("sessionsEmpty")}</li>
                ) : (
                  filteredSessions.map((row) => (
                    <li key={`${row.tool}:${row.workspaceId || ""}:${row.id}`}>
                      <button
                        type="button"
                        className="flex w-full flex-col gap-0.5 px-3 py-2.5 text-left transition-colors hover:bg-secondary/50"
                        onClick={() => openDetail(row)}
                      >
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="inline-flex min-w-0 items-center gap-1.5">
                            <ProviderMark tool={row.tool} size={14} />
                            <span className="truncate text-sm font-medium">{row.title || row.id}</span>
                          </span>
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {formatWhen(row.updatedAt, locale)}
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-x-2 text-[11px] text-muted-foreground">
                          <span>{row.tool}</span>
                          {row.status && row.status !== "active" ? <span>{row.status}</span> : null}
                          {row.projectPath ? (
                            <span className="truncate" title={row.projectPath}>
                              {row.projectPath}
                            </span>
                          ) : null}
                        </div>
                      </button>
                    </li>
                  ))
                )}
              </ul>
            </div>
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
