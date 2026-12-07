import React, { useCallback, useEffect, useState } from "react";
import { Check, ChevronDown, ChevronRight, Copy, KeyRound, Shield } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { fill } from "@/i18n";
import { fetchSettings, saveSettings } from "@/lib/backend";

/**
 * Live peer pairing & node privacy controls.
 * Designed as a clean 2-step workflow: (1) expose this device, (2) pair peers to control.
 */
export default function PrivacySettingsPanel({ t, deviceName: deviceNameProp = "" }) {
  const [enabled, setEnabled] = useState(true);
  const [allowRemoteRead, setAllowRemoteRead] = useState(false);
  const [allowRemoteConfigWrite, setAllowRemoteConfigWrite] = useState(false);
  const [hasToken, setHasToken] = useState(false);
  const [revealedToken, setRevealedToken] = useState("");
  const [localDevice, setLocalDevice] = useState(deviceNameProp);
  const [peers, setPeers] = useState([]);
  const [draftPeer, setDraftPeer] = useState({ device: "", baseUrl: "", token: "" });
  const [pasteInput, setPasteInput] = useState("");
  const [showMasterDanger, setShowMasterDanger] = useState(false);
  const [showRawToken, setShowRawToken] = useState(false);
  const [bundleCopied, setBundleCopied] = useState(false);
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
    if (settings?.sync?.deviceName) {
      setLocalDevice(settings.sync.deviceName);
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

  const copyPairingBundle = async () => {
    setError(null);
    setNote(null);
    try {
      let token = revealedToken;
      if (!token) {
        const next = await persist({ revealToken: true }, {});
        token = next?.sessionNode?.token || "";
      }
      if (!token) {
        setError(t("privacyTokenEmpty"));
        return;
      }
      const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3847";
      const dev = (deviceNameProp || localDevice || "local").trim() || "local";
      const bundle = JSON.stringify({ device: dev, baseUrl: origin, token });
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(bundle);
        setBundleCopied(true);
        setNote(t("liveBundleCopied"));
        setTimeout(() => setBundleCopied(false), 2000);
      }
    } catch (e) {
      setError(e?.message || String(e));
    }
  };

  const handlePasteBundle = (raw) => {
    setPasteInput(raw);
    const trimmed = String(raw || "").trim();
    if (!trimmed) return;
    if (!trimmed.startsWith("{")) return;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && (parsed.device || parsed.baseUrl || parsed.token)) {
        setDraftPeer({
          device: String(parsed.device || ""),
          baseUrl: String(parsed.baseUrl || ""),
          token: String(parsed.token || ""),
        });
        setError(null);
        setNote(t("livePasteBundleApplied"));
        setPasteInput("");
      }
    } catch {
      /* wait until full JSON pasted */
    }
  };

  return (
    <div id="sync-live-node" className="flex flex-col gap-4 scroll-mt-4">
      <div className="flex items-start gap-2.5 rounded-lg border border-primary/20 bg-primary/5 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
        <Shield className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden />
        <span>{t("liveGuideBanner")}</span>
      </div>

      <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
        {/* Role A: Host (allow peers to access this device) */}
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">{t("liveStep1Title")}</CardTitle>
            <CardDescription>{t("liveStep1Subtitle")}</CardDescription>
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

            {(allowRemoteRead || hasToken) && (
              <div className="space-y-2.5 rounded-lg border border-border/80 bg-secondary/25 p-3">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <KeyRound className="h-3.5 w-3.5 text-primary" aria-hidden />
                      <span>{t("liveQuickBundleTitle")}</span>
                    </div>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">{t("liveQuickBundleHint")}</p>
                    <p className="mt-1 font-mono text-[11px] text-foreground/80">
                      {fill(t("liveOriginLabel"), {
                        origin: typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:3847",
                      })}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy || !hasToken}
                    onClick={copyPairingBundle}
                    className="shrink-0 gap-1.5"
                  >
                    {bundleCopied ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
                    {t("liveCopyBundle")}
                  </Button>
                </div>

                <div className="border-t border-border/50 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowRawToken((v) => !v)}
                    className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                  >
                    {showRawToken ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                    {t("privacyTokenTitle")}
                  </button>
                  {showRawToken && (
                    <div className="mt-2 space-y-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Input
                          readOnly
                          value={revealedToken || (hasToken ? "••••••••••••••••" : "")}
                          placeholder={t("privacyTokenEmpty")}
                          className="h-8 min-w-[10rem] flex-1 font-mono text-xs"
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
                      <div className="flex flex-wrap gap-1.5">
                        <Button type="button" size="sm" variant="secondary" disabled={busy || !hasToken} onClick={onReveal}>
                          {t("privacyTokenReveal")}
                        </Button>
                        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onRotate}>
                          {t("privacyTokenRotate")}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="border-t border-border/60 pt-2">
              <button
                type="button"
                onClick={() => setShowMasterDanger((v) => !v)}
                className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              >
                {showMasterDanger ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                {t("liveAdvancedDanger")}
              </button>
              {showMasterDanger && (
                <label className="mt-2.5 flex items-start justify-between gap-4 rounded-md border border-border/70 bg-secondary/20 p-2.5">
                  <span className="min-w-0">
                    <span className="block text-xs font-medium">{t("privacyNodeEnabled")}</span>
                    <span className="mt-0.5 block text-[11px] text-muted-foreground">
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
              )}
            </div>
          </CardContent>
        </Card>

        {/* Role B: Viewer (devices this machine accesses) */}
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">{t("liveStep2Title")}</CardTitle>
            <CardDescription>{t("liveStep2Subtitle")}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <ul className="flex flex-col gap-2">
              {peers.length === 0 ? (
                <li className="rounded-md border border-dashed border-border/80 px-3 py-3 text-xs text-muted-foreground">
                  {t("privacyPeersEmpty")}
                </li>
              ) : (
                peers.map((p) => (
                  <li
                    key={p.device}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 px-2.5 py-2 text-sm"
                  >
                    <span className="min-w-0 truncate">
                      <span className="font-medium">{p.device}</span>
                      <span className="ml-2 text-xs text-muted-foreground">{p.baseUrl}</span>
                      {p.hasToken ? (
                        <span className="ml-2 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          {t("privacyPeerHasToken")}
                        </span>
                      ) : null}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs text-destructive"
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

            <div className="space-y-2.5 rounded-lg border border-border/70 bg-secondary/20 p-3">
              <Input
                value={pasteInput}
                onChange={(e) => handlePasteBundle(e.target.value)}
                placeholder={t("livePasteBundlePlaceholder")}
                className="h-8 text-xs"
              />
              <div className="grid gap-2 sm:grid-cols-3">
                <Input
                  placeholder={t("privacyPeerDevice")}
                  value={draftPeer.device}
                  onChange={(e) => setDraftPeer((d) => ({ ...d, device: e.target.value }))}
                  className="h-8 text-xs"
                />
                <Input
                  placeholder={t("privacyPeerBaseUrl")}
                  value={draftPeer.baseUrl}
                  onChange={(e) => setDraftPeer((d) => ({ ...d, baseUrl: e.target.value }))}
                  className="h-8 text-xs"
                />
                <Input
                  placeholder={t("privacyPeerToken")}
                  value={draftPeer.token}
                  onChange={(e) => setDraftPeer((d) => ({ ...d, token: e.target.value }))}
                  className="h-8 text-xs"
                />
              </div>
              <div className="flex justify-end">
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
            </div>
          </CardContent>
        </Card>
      </div>

      {note ? <p role="status" className="text-xs text-success">{note}</p> : null}
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
