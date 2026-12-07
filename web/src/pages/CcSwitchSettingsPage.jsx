import React, { useEffect, useState } from "react";
import { RefreshCw, Save } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { fill } from "@/i18n";
import { ccSwitchSyncNow, fetchCcSwitchStatus, fetchSettings, saveSettings } from "@/lib/backend";
import { cn } from "@/lib/utils";

/**
 * Standalone Settings -> CC Switch bridge page (multi-device usage -> cc-switch.db).
 */
export default function CcSwitchSettingsPage({ t, locale }) {
  const [form, setForm] = useState({ enabled: false, dbPath: "", includeLocal: false, interval: "60" });
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [note, setNote] = useState(null);

  const load = async () => {
    try {
      const [settings, st] = await Promise.all([fetchSettings(), fetchCcSwitchStatus().catch(() => null)]);
      setForm({
        enabled: settings.ccSwitch?.enabled === true,
        dbPath: settings.ccSwitch?.dbPath || "",
        includeLocal: settings.ccSwitch?.includeLocal === true,
        interval: String(settings.ccSwitch?.interval || 60),
      });
      if (st) setStatus(st);
    } catch (e) {
      setError(e.message || String(e));
    }
  };

  useEffect(() => {
    load();
  }, []);

  const save = async (withRun) => {
    setError(null);
    setNote(null);
    setBusy(withRun ? "run" : "save");
    try {
      const saved = await saveSettings({ ccSwitch: { ...form, interval: Number(form.interval) } });
      setForm({
        enabled: saved.ccSwitch?.enabled === true,
        dbPath: saved.ccSwitch?.dbPath || "",
        includeLocal: saved.ccSwitch?.includeLocal === true,
        interval: String(saved.ccSwitch?.interval || 60),
      });
      if (!withRun) {
        setNote(t("saved"));
      } else {
        if (!saved.ccSwitch?.enabled) throw new Error(t("ccSwitchDisabledError"));
        const result = await ccSwitchSyncNow();
        if (result.paused) {
          setNote(fill(t("ccSwitchPausedNotice"), { detail: result.detail || result.reason || "" }));
        } else if (!result.ok) {
          throw new Error(result.error || result.reason || t("ccSwitchRunFailed"));
        } else {
          setNote(fill(t("ccSwitchRunDone"), { inserted: result.inserted || 0, updated: result.updated || 0 }));
        }
      }
      const st = await fetchCcSwitchStatus().catch(() => null);
      if (st) setStatus(st);
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setBusy(null);
    }
  };

  const lastRun = Date.parse(status?.lastRunAt || "");
  const paused = status?.pausedByConflict === true;
  const result = status?.lastResult || {};

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-lg font-semibold tracking-tight">{t("settingsSectionCcSwitch")}</h2>
        <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{t("ccSwitchDesc")}</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>{t("ccSwitchTitle")}</CardTitle>
          <CardDescription>{t("ccSwitchDesc")}</CardDescription>
        </CardHeader>
        <CardContent>
          {paused && (
            <div role="alert" className="mb-4 rounded-lg border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-warning">
              <strong>{t("ccSwitchConflictTitle")}</strong>
              <p className="mt-1 text-xs">{fill(t("ccSwitchConflictDetail"), { detail: status.conflictDetail || status.conflictReason || "" })}</p>
              <p className="mt-1 text-xs">{t("ccSwitchConflictResume")}</p>
            </div>
          )}
          {!paused && status && Object.keys(status.watermarks || {}).length > 0 && (
            <div role="status" className="mb-4 rounded-lg border border-border/60 bg-muted/20 px-4 py-3 text-sm text-muted-foreground">
              <strong className="text-foreground">{t("ccSwitchCoexistTitle")}</strong>
              <p className="mt-1 text-xs">{fill(t("ccSwitchCoexistDetail"), {
                apps: Object.entries(status.watermarks)
                  .map(([app, sec]) => `${app} @ ${new Date(sec * 1000).toLocaleString(locale === "zh" ? "zh-CN" : "en-US", { hour12: false })}`)
                  .join(" · "),
              })}</p>
            </div>
          )}
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              save(false);
            }}
          >
            <label className="flex items-center justify-between gap-4">
              <span className="text-sm font-medium">{t("ccSwitchEnabled")}</span>
              <Switch
                checked={form.enabled}
                disabled={Boolean(busy)}
                onCheckedChange={(checked) => setForm((c) => ({ ...c, enabled: checked }))}
                aria-label={t("ccSwitchEnabled")}
              />
            </label>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block space-y-1.5 text-sm">
                <span className="font-medium">{t("ccSwitchDbPath")}</span>
                <Input
                  value={form.dbPath}
                  disabled={Boolean(busy)}
                  placeholder={t("ccSwitchDbPathPlaceholder")}
                  onChange={(event) => setForm((c) => ({ ...c, dbPath: event.target.value }))}
                />
              </label>
              <label className="block space-y-1.5 text-sm">
                <span className="font-medium">{t("ccSwitchInterval")}</span>
                <Input
                  type="number"
                  min="30"
                  step="1"
                  value={form.interval}
                  disabled={Boolean(busy)}
                  onChange={(event) => setForm((c) => ({ ...c, interval: event.target.value }))}
                />
                <span className="block text-xs font-normal text-muted-foreground">{t("ccSwitchIntervalHint")}</span>
              </label>
              <label className="flex items-center justify-between gap-4 sm:col-span-2">
                <span className="text-sm">{t("ccSwitchIncludeLocal")}</span>
                <Switch
                  checked={form.includeLocal}
                  disabled={Boolean(busy)}
                  onCheckedChange={(checked) => setForm((c) => ({ ...c, includeLocal: checked }))}
                  aria-label={t("ccSwitchIncludeLocal")}
                />
              </label>
            </div>

            {status && (
              <div className="rounded-lg border border-border/60 bg-muted/20 px-4 py-3 text-xs text-muted-foreground">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className={cn("inline-block h-2 w-2 rounded-full", form.enabled ? (paused ? "bg-warning" : "bg-success") : "bg-muted-foreground")} />
                  <span className="font-medium text-foreground">
                    {form.enabled ? (paused ? t("ccSwitchStatePaused") : t("ccSwitchStateOn")) : t("ccSwitchStateOff")}
                  </span>
                  {Number.isFinite(lastRun) && (
                    <span>{fill(t("ccSwitchLastRun"), { time: new Date(lastRun).toLocaleString(locale === "zh" ? "zh-CN" : "en-US", { hour12: false }) })}</span>
                  )}
                </div>
                {form.enabled && status.lastRunAt && (
                  <p className="mt-2">
                    {fill(t("ccSwitchRows"), {
                      inserted: result.inserted || 0,
                      updated: result.updated || 0,
                      unchanged: result.unchanged || 0,
                      pruned: result.pruned || 0,
                    })}
                    {Object.keys(result.byDevice || {}).length
                      ? " · " +
                        Object.entries(result.byDevice)
                          .map(([dev, n]) => fill(t("ccSwitchDeviceRows"), { device: dev, n }))
                          .join(" · ")
                      : ""}
                  </p>
                )}
                {status.lastError && <p role="alert" className="mt-2 text-destructive">{fill(t("ccSwitchLastError"), { error: status.lastError })}</p>}
                {!form.enabled && <p className="mt-2">{t("ccSwitchOffHint")}</p>}
              </div>
            )}

            {error && <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</div>}
            {note && <div role="status" className="rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-xs text-success">{note}</div>}

            <div className="flex flex-col gap-3 border-t border-border/60 pt-4 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-xs text-muted-foreground">{t("ccSwitchDaemonHint")}</p>
              <div className="flex shrink-0 gap-2">
                <Button type="submit" variant="secondary" disabled={Boolean(busy)}>
                  <Save aria-hidden />{busy === "save" ? t("saving") : t("save")}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={Boolean(busy) || !form.enabled || paused}
                  title={paused ? t("ccSwitchRunBlockedByConflict") : undefined}
                  onClick={() => save(true)}
                >
                  <RefreshCw className={cn(busy === "run" && "icon-spin")} aria-hidden />
                  {busy === "run" ? t("ccSwitchRunning") : t("ccSwitchRunNow")}
                </Button>
              </div>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
