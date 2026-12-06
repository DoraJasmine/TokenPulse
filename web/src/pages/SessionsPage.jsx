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
import {
  fetchSessionPeers,
  fetchSessionPreview,
  fetchSessions,
  fetchSessionSources,
} from "@/lib/backend";
import { cn } from "@/lib/utils";

function formatWhen(iso, locale) {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  try {
    return new Date(ms).toLocaleString(locale === "zh-CN" ? "zh-CN" : "en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

/**
 * Local multi-tool sessions list + privacy-safe text preview.
 * Preview is plain text only (no HTML injection).
 */
export default function SessionsPage({ t, locale }) {
  const [sources, setSources] = useState([]);
  const [peers, setPeers] = useState([]);
  const [device, setDevice] = useState("local");
  const [tool, setTool] = useState("all");
  const [status, setStatus] = useState("active");
  const [query, setQuery] = useState("");
  const [sessions, setSessions] = useState([]);
  const [selected, setSelected] = useState(null);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [error, setError] = useState(null);

  const reload = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const [src, peerPayload, list] = await Promise.all([
        fetchSessionSources().catch(() => ({ sources: [] })),
        fetchSessionPeers().catch(() => ({ peers: [] })),
        fetchSessions(null, status, null, tool === "all" ? null : tool, device),
      ]);
      setSources(src.sources || []);
      setPeers(peerPayload.peers || []);
      setSessions(list.sessions || []);
      setSelected(null);
      setPreview(null);
    } catch (e) {
      setError(e?.message || String(e));
      setSessions([]);
    } finally {
      setBusy(false);
    }
  }, [status, tool, device]);

  useEffect(() => {
    reload();
  }, [reload]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter((s) => {
      const hay = `${s.title || ""} ${s.id} ${s.projectPath || ""} ${s.tool || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [sessions, query]);

  const openPreview = async (row) => {
    setSelected(row);
    setPreview(null);
    setPreviewBusy(true);
    setError(null);
    try {
      const out = await fetchSessionPreview(null, row.workspaceId, row.id, row.status, {
        tool: row.tool,
        sourcePath: row.sourcePath || null,
        device,
      });
      setPreview(out);
    } catch (e) {
      setError(e?.message || String(e));
    } finally {
      setPreviewBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4 pb-8 lg:flex-row lg:items-start">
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
                    <SelectItem key={p.device} value={p.device}>
                      {p.device}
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
                  {sources.map((s) => (
                    <SelectItem key={s.id} value={s.id} disabled={!s.available}>
                      {s.label}
                      {!s.available ? ` (${t("sessionsUnavailable")})` : ""}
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

            <div
              className="max-h-[min(70vh,40rem)] overflow-auto thin-scroll rounded-md border border-border"
              role="region"
              aria-label={t("sessionsListLabel")}
              tabIndex={0}
            >
              <ul className="divide-y divide-border/70">
                {filtered.length === 0 ? (
                  <li className="p-4 text-sm text-muted-foreground">{t("sessionsEmpty")}</li>
                ) : (
                  filtered.map((row) => {
                    const active =
                      selected &&
                      selected.id === row.id &&
                      selected.tool === row.tool &&
                      selected.workspaceId === row.workspaceId;
                    return (
                      <li key={`${row.tool}:${row.workspaceId || ""}:${row.id}`}>
                        <button
                          type="button"
                          className={cn(
                            "flex w-full flex-col gap-0.5 px-3 py-2.5 text-left transition-colors hover:bg-secondary/50",
                            active && "bg-secondary/70"
                          )}
                          onClick={() => openPreview(row)}
                        >
                          <div className="flex items-baseline justify-between gap-2">
                            <span className="truncate text-sm font-medium">{row.title || row.id}</span>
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
                    );
                  })
                )}
              </ul>
            </div>
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
          </CardContent>
        </Card>
      </div>

      <Card className="min-w-0 flex-1 lg:sticky lg:top-3 lg:max-w-xl">
        <CardHeader className="pb-2">
          <CardTitle className="text-base">{t("sessionsPreviewTitle")}</CardTitle>
          <CardDescription>
            {selected
              ? `${selected.tool} · ${selected.title || selected.id}`
              : t("sessionsPreviewHint")}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {previewBusy ? (
            <p className="text-sm text-muted-foreground">{t("sessionsLoading")}</p>
          ) : !preview ? (
            <p className="text-sm text-muted-foreground">{t("sessionsPreviewEmpty")}</p>
          ) : (
            <div className="flex max-h-[min(70vh,40rem)] flex-col gap-3 overflow-y-auto thin-scroll">
              {preview.truncated ? (
                <p className="text-[11px] text-amber-700 dark:text-amber-400">{t("sessionsPreviewTruncated")}</p>
              ) : null}
              {(preview.messages || []).map((msg, i) => (
                <div key={`${msg.role}-${i}`} className="rounded-md border border-border/70 bg-secondary/20 px-3 py-2">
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
