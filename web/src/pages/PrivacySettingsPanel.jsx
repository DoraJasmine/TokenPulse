import React, { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { fetchSettings, saveSettings } from "@/lib/backend";

/**
 * sessionNode privacy controls — local UI only; token never enters sync JSON.
 */
export default function PrivacySettingsPanel({ t }) {
  const [enabled, setEnabled] = useState(true);
  const [allowRemoteRead, setAllowRemoteRead] = useState(false);
  const [hasToken, setHasToken] = useState(false);
  const [revealedToken, setRevealedToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [error, setError] = useState(null);

  const applyView = useCallback((settings) => {
    const sn = settings?.sessionNode || {};
    setEnabled(sn.enabled === true);
    setAllowRemoteRead(sn.allowRemoteRead === true);
    setHasToken(sn.hasToken === true);
    if (typeof sn.token === "string" && sn.token) {
      setRevealedToken(sn.token);
    }
  }, []);

  const reload = useCallback(async () => {
    const settings = await fetchSettings();
    applyView(settings);
    return settings;
  }, [applyView]);

  useEffect(() => {
    let alive = true;
    reload().catch((e) => {
      if (alive) setError(e?.message || String(e));
    });
    return () => {
      alive = false;
    };
  }, [reload]);

  const persist = async (patch, { noteKey } = {}) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const next = await saveSettings({
        sessionNode: {
          enabled,
          allowRemoteRead,
          ...patch,
        },
      });
      applyView(next);
      if (noteKey) setNote(t(noteKey));
      return next;
    } catch (e) {
      setError(e?.message || String(e));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const onEnabled = async (checked) => {
    setEnabled(checked);
    try {
      await persist({ enabled: checked }, { noteKey: "privacySaved" });
    } catch {
      setEnabled(!checked);
    }
  };

  const onAllowRemote = async (checked) => {
    setAllowRemoteRead(checked);
    try {
      const next = await persist(
        {
          allowRemoteRead: checked,
          // First enable mints a token in sanitize; reveal once so the peer can be configured.
          ...(checked && !hasToken ? { revealToken: true } : {}),
        },
        { noteKey: "privacySaved" }
      );
      if (checked && next?.sessionNode?.token) {
        setNote(t("privacyTokenMinted"));
      }
    } catch {
      setAllowRemoteRead(!checked);
    }
  };

  const onRotate = async () => {
    setRevealedToken("");
    await persist({ rotateToken: true }, { noteKey: "privacyTokenRotated" });
  };

  const onReveal = async () => {
    await persist({ revealToken: true }, { noteKey: "privacyTokenRevealed" });
  };

  const copyToken = async () => {
    if (!revealedToken || !navigator?.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(revealedToken);
      setNote(t("privacyTokenCopied"));
    } catch (e) {
      setError(e?.message || String(e));
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle>{t("privacyTitle")}</CardTitle>
          <CardDescription>{t("privacySubtitle")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <label className="flex items-start justify-between gap-4">
            <span className="min-w-0">
              <span className="block text-sm font-medium">{t("privacyNodeEnabled")}</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {t("privacyNodeEnabledHint")}
              </span>
            </span>
            <Switch
              checked={enabled}
              disabled={busy}
              onCheckedChange={onEnabled}
              aria-label={t("privacyNodeEnabled")}
            />
          </label>

          <label className="flex items-start justify-between gap-4">
            <span className="min-w-0">
              <span className="block text-sm font-medium">{t("privacyAllowRemote")}</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {t("privacyAllowRemoteHint")}
              </span>
            </span>
            <Switch
              checked={allowRemoteRead}
              disabled={busy || !enabled}
              onCheckedChange={onAllowRemote}
              aria-label={t("privacyAllowRemote")}
            />
          </label>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle>{t("privacyTokenTitle")}</CardTitle>
          <CardDescription>{t("privacyTokenHint")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              readOnly
              value={revealedToken || (hasToken ? "••••••••••••••••" : "")}
              placeholder={t("privacyTokenEmpty")}
              className="min-w-[12rem] flex-1 font-mono text-xs"
              aria-label={t("privacyTokenTitle")}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || !hasToken || !revealedToken}
              onClick={copyToken}
            >
              {t("privacyTokenCopy")}
            </Button>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy || !hasToken}
              onClick={onReveal}
            >
              {t("privacyTokenReveal")}
            </Button>
            <Button type="button" size="sm" disabled={busy} onClick={onRotate}>
              {t("privacyTokenRotate")}
            </Button>
          </div>
          {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
        </CardContent>
      </Card>
    </div>
  );
}
