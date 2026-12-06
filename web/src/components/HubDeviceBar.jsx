import React, { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { fetchConfigManifestDiff } from "@/lib/backend";

/**
 * Device + mode switcher for MCP/Skills hubs.
 * local = editable; peer manifest = read-only sync cache; peer live = HTTP proxy.
 */
export default function HubDeviceBar({
  t,
  device,
  mode,
  peers,
  busy,
  onDeviceChange,
  onModeChange,
  onApplyManifest,
  onSyncManifests,
  onOpenSettings,
  readOnly,
}) {
  const peerMeta = peers.find((p) => p.device === device);
  const canLive = device !== "local" && peerMeta?.hasLive;
  const canManifest = device !== "local" && peerMeta?.hasManifest;
  const [diffDialog, setDiffDialog] = useState(null); // null | { loading, diff, error }

  const openApplyDiff = async () => {
    if (!device || device === "local") return;
    setDiffDialog({ loading: true, diff: null, error: null });
    try {
      const diff = await fetchConfigManifestDiff(device);
      setDiffDialog({ loading: false, diff, error: null });
    } catch (err) {
      setDiffDialog({
        loading: false,
        diff: null,
        error: err?.message || String(err),
      });
    }
  };

  const confirmApply = async () => {
    setDiffDialog(null);
    if (onApplyManifest) await onApplyManifest();
  };

  const peerSuffix = (p) => {
    if (p.hasLive && p.hasManifest) return "";
    if (p.hasManifest) return ` (${t("hubModeManifest")})`;
    if (p.hasLive) return ` (${t("hubModeLive")})`;
    return ` (${t("hubPeerUsageOnly")})`;
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <Select value={device} onValueChange={onDeviceChange}>
          <SelectTrigger className="w-full sm:w-48" aria-label={t("hubFilterDevice")}>
            <SelectValue placeholder={t("hubFilterDevice")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="local">{t("hubDeviceLocal")}</SelectItem>
            {peers.map((p) => (
              <SelectItem key={p.device} value={p.device}>
                {p.device}
                {peerSuffix(p)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {device !== "local" ? (
          <Select
            value={mode}
            onValueChange={onModeChange}
            disabled={busy || (!canLive && !canManifest)}
          >
            <SelectTrigger className="w-full sm:w-40" aria-label={t("hubFilterMode")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="manifest" disabled={!canManifest}>
                {t("hubModeManifest")}
              </SelectItem>
              <SelectItem value="live" disabled={!canLive}>
                {t("hubModeLive")}
              </SelectItem>
            </SelectContent>
          </Select>
        ) : null}

        {onSyncManifests ? (
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onSyncManifests}>
            {t("hubSyncManifests")}
          </Button>
        ) : null}

        {readOnly && mode === "manifest" && canManifest && onApplyManifest ? (
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={openApplyDiff}>
            {t("hubApplyManifest")}
          </Button>
        ) : null}

        {device !== "local" && !canLive && onOpenSettings ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-xs text-primary"
            onClick={() => onOpenSettings("privacy")}
          >
            {t("hubConfigLive")}
          </Button>
        ) : null}

        {readOnly ? (
          <Badge variant="secondary" className="w-fit">
            {t("hubReadOnlyHint")}
          </Badge>
        ) : device !== "local" && mode === "live" ? (
          <Badge variant="outline" className="w-fit border-success/50 text-success">
            {t("hubPeerLiveWritable").replace("{device}", device)}
          </Badge>
        ) : null}
      </div>

      {device !== "local" && mode === "manifest" && !canManifest ? (
        <p className="t-caption">{t("hubNoManifestYet")}</p>
      ) : null}
      {device !== "local" && mode === "live" && !canLive ? (
        <p className="t-caption">{t("hubNoLiveHint")}</p>
      ) : null}

      <Dialog open={!!diffDialog} onOpenChange={(open) => !open && setDiffDialog(null)}>
        <DialogContent className="w-[min(32rem,calc(100vw-2rem))]" closeLabel={t("cancel")}>
          <DialogHeader>
            <DialogTitle>{t("hubApplyDiffTitle")}</DialogTitle>
            <DialogDescription>
              {t("hubApplyDiffSubtitle").replace("{device}", device)}
            </DialogDescription>
          </DialogHeader>
          {diffDialog?.loading ? (
            <p className="text-sm text-muted-foreground">{t("loading")}</p>
          ) : diffDialog?.error ? (
            <p className="text-sm text-destructive">{diffDialog.error}</p>
          ) : diffDialog?.diff ? (
            <div className="flex flex-col gap-2 text-xs">
              {diffDialog.diff.empty ? (
                <p className="text-muted-foreground">{t("hubApplyDiffEmpty")}</p>
              ) : (
                <>
                  {diffDialog.diff.mcpAdded?.length ? (
                    <div className="rounded-md border border-border/70 bg-secondary/30 p-2.5">
                      <div className="font-medium text-foreground">
                        {t("hubApplyDiffMcpAdded").replace("{n}", String(diffDialog.diff.mcpAdded.length))}
                      </div>
                      <div className="mt-1 text-muted-foreground">
                        {diffDialog.diff.mcpAdded.map((s) => s.name || s.id).join(" · ")}
                      </div>
                    </div>
                  ) : null}
                  {diffDialog.diff.mcpChanged?.length ? (
                    <div className="rounded-md border border-border/70 bg-secondary/30 p-2.5">
                      <div className="font-medium text-foreground">
                        {t("hubApplyDiffMcpChanged").replace("{n}", String(diffDialog.diff.mcpChanged.length))}
                      </div>
                      <div className="mt-1 text-muted-foreground">
                        {diffDialog.diff.mcpChanged.map((s) => s.id).join(" · ")}
                      </div>
                    </div>
                  ) : null}
                  {diffDialog.diff.skillsAdded?.length ? (
                    <div className="rounded-md border border-border/70 bg-secondary/30 p-2.5">
                      <div className="font-medium text-foreground">
                        {t("hubApplyDiffSkillsAdded").replace("{n}", String(diffDialog.diff.skillsAdded.length))}
                      </div>
                      <div className="mt-1 text-muted-foreground">
                        {diffDialog.diff.skillsAdded.map((s) => s.name || s.directory).join(" · ")}
                      </div>
                    </div>
                  ) : null}
                  {diffDialog.diff.skillsChanged?.length ? (
                    <div className="rounded-md border border-border/70 bg-secondary/30 p-2.5">
                      <div className="font-medium text-foreground">
                        {t("hubApplyDiffSkillsChanged").replace("{n}", String(diffDialog.diff.skillsChanged.length))}
                      </div>
                      <div className="mt-1 text-muted-foreground">
                        {diffDialog.diff.skillsChanged.map((s) => s.directory).join(" · ")}
                      </div>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setDiffDialog(null)}>
              {t("cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy || diffDialog?.loading || !!diffDialog?.error}
              onClick={confirmApply}
            >
              {t("hubApplyDiffConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
