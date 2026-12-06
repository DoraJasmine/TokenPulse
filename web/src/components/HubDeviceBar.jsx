import React from "react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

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
  readOnly,
}) {
  const peerMeta = peers.find((p) => p.device === device);
  const canLive = device !== "local" && peerMeta?.hasLive;
  const canManifest = device !== "local" && peerMeta?.hasManifest;

  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
      <Select value={device} onValueChange={onDeviceChange}>
        <SelectTrigger className="w-full sm:w-44" aria-label={t("hubFilterDevice")}>
          <SelectValue placeholder={t("hubFilterDevice")} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="local">{t("hubDeviceLocal")}</SelectItem>
          {peers.map((p) => (
            <SelectItem key={p.device} value={p.device}>
              {p.device}
              {p.hasManifest && !p.hasLive ? ` (${t("hubModeManifest")})` : ""}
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

      {readOnly && mode === "manifest" && device !== "local" && onApplyManifest ? (
        <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={onApplyManifest}>
          {t("hubApplyManifest")}
        </Button>
      ) : null}

      {readOnly ? (
        <span className="text-xs text-muted-foreground">{t("hubReadOnlyHint")}</span>
      ) : null}
    </div>
  );
}
