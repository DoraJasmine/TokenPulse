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
  const [allowRemoteConfigWrite, setAllowRemoteConfigWrite] = useState(false);
  const [hasToken, setHasToken] = useState(false);
  const [revealedToken, setRevealedToken] = useState("");
  const [peers, setPeers] = useState([]);
  const [draftPeer, setDraftPeer] = useState({ device: "", baseUrl: "", token: "" });
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [error, setError] = useState(null);

  const applyView = useCallback((settings) => {
    const sn = settings?.sessionNode || {};
    setEnabled(sn.enabled === true);
    setAllowRemoteRead(sn.allowRemoteRead === true);
    setAllowRemoteConfigWrite(sn.allowRemoteConfigWrite === true);
    setHasToken(sn.hasToken === true);
    if (typeof sn.token === "string" && sn.token) {
      setRevealedToken(sn.token);
    }
    setPeers(
      (settings.sessionPeers || []).map((p) => ({
        device: p.device,
        baseUrl: p.baseUrl,
        token: "",
        hasToken: p.hasToken === true,
      }))
    );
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
          allowRemoteConfigWrite,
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

  const persistPeers = async (list) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const next = await saveSettings({
        sessionPeers: list.map((p) => ({
          device: p.device,
          baseUrl: p.baseUrl,
          // Blank keeps stored token on the server.
          token: p.token || "",
        })),
      });
      applyView(next);
      setNote(t("privacyPeersSaved"));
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

  const onAllowRemoteConfig = async (checked) => {
    setAllowRemoteConfigWrite(checked);
    try {
      await persist({ allowRemoteConfigWrite: checked }, { noteKey: "privacySaved" });
    } catch {
      setAllowRemoteConfigWrite(!checked);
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
    <div id="sync-live-node" className="flex flex-col gap-4 scroll-mt-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle>{t("privacyTitle")}</CardTitle>
          <CardDescription>{t("privacySubtitle")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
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

          <label className="flex items-start justify-between gap-4">
            <span className="min-w-0">
              <span className="block text-sm font-medium">{t("privacyAllowRemoteConfig")}</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                {t("privacyAllowRemoteConfigHint")}
              </span>
            </span>
            <Switch
              checked={allowRemoteConfigWrite}
              disabled={busy || !enabled || !allowRemoteRead}
              onCheckedChange={onAllowRemoteConfig}
              aria-label={t("privacyAllowRemoteConfig")}
            />
          </label>

          <div className="border-t border-border/60 pt-3">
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
          </div>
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

      <Card>
        <CardHeader className="pb-2">
          <CardTitle>{t("privacyPeersTitle")}</CardTitle>
          <CardDescription>{t("privacyPeersHint")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <ul className="flex flex-col gap-2">
            {peers.length === 0 ? (
              <li className="text-xs text-muted-foreground">{t("privacyPeersEmpty")}</li>
            ) : (
              peers.map((p) => (
                <li
                  key={p.device}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 px-2 py-1.5 text-sm"
                >
                  <span className="min-w-0 truncate">
                    <span className="font-medium">{p.device}</span>
                    <span className="ml-2 text-xs text-muted-foreground">{p.baseUrl}</span>
                    {p.hasToken ? (
                      <span className="ml-2 text-[11px] text-muted-foreground">{t("privacyPeerHasToken")}</span>
                    ) : null}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="text-destructive"
                    disabled={busy}
                    onClick={async () => {
                      const next = peers.filter((x) => x.device !== p.device);
                      setPeers(next);
                      try {
                        await persistPeers(next);
                      } catch {
                        await reload().catch(() => {});
                      }
                    }}
                  >
                    {t("privacyPeerRemove")}
                  </Button>
                </li>
              ))
            )}
          </ul>
          <div className="grid gap-2 sm:grid-cols-3">
            <Input
              placeholder={t("privacyPeerDevice")}
              value={draftPeer.device}
              onChange={(e) => setDraftPeer((d) => ({ ...d, device: e.target.value }))}
            />
            <Input
              placeholder={t("privacyPeerBaseUrl")}
              value={draftPeer.baseUrl}
              onChange={(e) => setDraftPeer((d) => ({ ...d, baseUrl: e.target.value }))}
            />
            <Input
              placeholder={t("privacyPeerToken")}
              value={draftPeer.token}
              onChange={(e) => setDraftPeer((d) => ({ ...d, token: e.target.value }))}
            />
          </div>
          <div>
            <Button
              type="button"
              size="sm"
              disabled={busy || !draftPeer.device.trim() || !draftPeer.baseUrl.trim()}
              onClick={async () => {
                const row = {
                  device: draftPeer.device.trim(),
                  baseUrl: draftPeer.baseUrl.trim(),
                  token: draftPeer.token.trim(),
                  hasToken: Boolean(draftPeer.token.trim()),
                };
                const next = [...peers.filter((p) => p.device !== row.device), row];
                setPeers(next);
                setDraftPeer({ device: "", baseUrl: "", token: "" });
                try {
                  await persistPeers(next);
                } catch {
                  await reload().catch(() => {});
                }
              }}
            >
              {t("privacyPeerAdd")}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
