import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { ProviderMark } from "@/components/usage/ProviderMark";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchSettings, fetchTools, fetchSyncStatus, saveSettings, syncNow } from "@/lib/backend";
import { fill } from "@/i18n";
import { toolVisibilityKey } from "@/lib/tool-visibility";
import { cn } from "@/lib/utils";

function registryToolsFallback(localTools) {
  return (localTools || []).map((t) => ({
    id: t.id,
    label: t.label || t.id,
    color: t.color,
    available: !!t.available,
    home: t.home || null,
  }));
}

function peerToolRows(peer, localTools) {
  const byId = new Map((peer?.tools || []).map((t) => [t.id, t]));
  // Align with local registry order/labels when possible
  const ids = [
    ...new Set([
      ...(localTools || []).map((t) => t.id),
      ...[...(byId.keys())],
    ]),
  ];
  return ids.map((id) => {
    const local = (localTools || []).find((t) => t.id === id);
    const remote = byId.get(id);
    return {
      id,
      label: local?.label || id,
      color: local?.color,
      available: remote ? remote.available !== false : false,
      home: remote?.home || null,
      known: !!remote,
    };
  });
}

export default function ToolsSettingsPage({ t, onSaved }) {
  const [device, setDevice] = useState("local");
  const [meta, setMeta] = useState(null);
  const [hidden, setHidden] = useState([]);
  const [busy, setBusy] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [syncEnabled, setSyncEnabled] = useState(false);
  const [note, setNote] = useState(null);
  const [error, setError] = useState(null);
  const saveSeq = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    const [toolsPayload, settings, syncStatus] = await Promise.all([
      fetchTools(),
      fetchSettings(),
      fetchSyncStatus().catch(() => null),
    ]);
    setMeta(toolsPayload);
    setHidden(settings.dashboard?.hiddenTools || []);
    setSyncEnabled(!!syncStatus?.enabled);
    return { toolsPayload, settings, syncStatus };
  }, []);

  useEffect(() => {
    let alive = true;
    reload()
      .catch((e) => {
        if (alive) setError(e?.message || String(e));
      });
    return () => {
      alive = false;
    };
  }, [reload]);

  /**
   * Low-frequency by design: no timer.
   * Local tab → cheap isAvailable re-stat only.
   * Peer tab → optional one-shot sync (only when you ask), then reload cache.
   */
  const detectNow = async () => {
    setDetecting(true);
    setError(null);
    setNote(null);
    try {
      let peerNote = null;
      const wantPeerSync = syncEnabled && device !== "local";
      if (wantPeerSync) {
        try {
          const result = await syncNow();
          const n = (result.peers || []).length;
          peerNote = fill(t("toolsDetectSynced"), { n });
        } catch (e) {
          peerNote = fill(t("toolsDetectSyncFailed"), { reason: e?.message || String(e) });
        }
      }
      await reload();
      setNote(peerNote || t("toolsDetectDone"));
    } catch (e) {
      setError(e?.message || String(e));
    } finally {
      setDetecting(false);
    }
  };

  const devices = useMemo(() => {
    const localLabel = (meta?.devices || []).find((d) => d.id === "local")?.label || t("toolsDeviceLocal");
    const peers = (meta?.peers || []).map((p) => ({
      id: p.device,
      label: p.device,
    }));
    return [{ id: "local", label: localLabel }, ...peers];
  }, [meta, t]);

  useEffect(() => {
    if (meta && device !== "local" && !devices.some((d) => d.id === device)) {
      setDevice("local");
    }
  }, [meta, device, devices]);

  const rows = useMemo(() => {
    const localTools = meta?.tools || [];
    if (device === "local") return registryToolsFallback(localTools);
    const peer = (meta?.peers || []).find((p) => p.device === device);
    return peerToolRows(peer, localTools);
  }, [meta, device]);

  const hiddenSet = useMemo(() => new Set(hidden), [hidden]);

  const persistHidden = async (nextHidden, rollbackHidden) => {
    const seq = ++saveSeq.current;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const saved = await saveSettings({ dashboard: { hiddenTools: nextHidden } });
      if (!mountedRef.current || seq !== saveSeq.current) return;
      setHidden(saved.dashboard?.hiddenTools || nextHidden);
      onSaved?.(saved);
      setNote(t("toolsSettingsSaved"));
    } catch (e) {
      if (!mountedRef.current || seq !== saveSeq.current) return;
      setHidden(rollbackHidden);
      setError(e?.message || String(e));
    } finally {
      if (mountedRef.current && seq === saveSeq.current) setBusy(false);
    }
  };

  const toggle = (toolId, visible) => {
    const key = toolVisibilityKey(device, toolId);
    const prev = hidden;
    const nextSet = new Set(prev);
    if (visible) nextSet.delete(key);
    else nextSet.add(key);
    const next = [...nextSet];
    setHidden(next);
    void persistHidden(next, prev);
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">{t("toolsSettingsTitle")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("toolsSettingsSubtitle")}</p>
      </div>

      <Tabs value={device} onValueChange={setDevice}>
        <TabsList aria-label={t("toolsDeviceSwitcher")} className="h-auto flex-wrap">
          {devices.map((d) => (
            <TabsTrigger key={d.id} value={d.id} className="px-3">
              {d.id === "local" ? t("toolsDeviceLocal") : d.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">{t("toolsListTitle")}</CardTitle>
          <CardDescription>{t("toolsListHint")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1 p-0 sm:px-2 sm:pb-2">
          {error ? <div className="px-4 py-2 text-sm text-destructive">{error}</div> : null}
          {!meta ? (
            <div className="mx-4 mb-4 h-24 animate-pulse rounded-lg bg-secondary/30" aria-busy="true" />
          ) : (
            <ul className="divide-y divide-border/50">
              {rows.map((row) => {
                const key = toolVisibilityKey(device, row.id);
                const visible = !hiddenSet.has(key);
                const installed = !!row.available;
                return (
                  <li
                    key={row.id}
                    className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-2">
                        <ProviderMark tool={row.id} size={16} color={row.color} />
                        <span className="t-strong text-sm">{row.label || row.id}</span>
                        <span
                          className={cn(
                            "rounded px-1.5 py-0.5 text-[10px] font-medium",
                            installed
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : "bg-secondary text-muted-foreground"
                          )}
                        >
                          {installed ? t("toolsInstalled") : t("toolsMissing")}
                        </span>
                      </div>
                      <p className="truncate font-mono text-[11px] text-muted-foreground" title={row.home || undefined}>
                        {row.home || t("toolsPathUnknown")}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-muted-foreground">{t("toolsShowInUi")}</span>
                      <Switch
                        checked={visible}
                        onCheckedChange={(on) => toggle(row.id, on)}
                        aria-label={`${row.label || row.id} ${t("toolsShowInUi")}`}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          variant="outline"
          onClick={detectNow}
          disabled={detecting || busy}
          className="gap-1.5"
          title={
            syncEnabled && device !== "local" ? t("toolsDetectHintSync") : t("toolsDetectHintLocal")
          }
        >
          <RefreshCw className={cn("h-4 w-4", detecting && "icon-spin")} aria-hidden />
          {detecting ? t("toolsDetecting") : t("toolsDetectNow")}
        </Button>
        {note ? <span className="text-sm text-muted-foreground">{note}</span> : null}
        {busy ? <span className="text-sm text-muted-foreground">{t("saving")}</span> : null}
      </div>
    </div>
  );
}
