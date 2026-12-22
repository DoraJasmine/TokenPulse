import { fetchJson } from "./api";
import { getDesktopVersion } from "./desktop";

export type InstallStrategy = "windows_nsis" | "linux_self_replace" | "deb_manual" | "manual";

export interface VersionCheckInfo {
  ok: boolean;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string;
  releaseName?: string | null;
  releaseNotes?: string | null;
  publishedAt?: string | null;
  canAutoUpdate?: boolean;
  installStrategy?: InstallStrategy;
  assetName?: string | null;
  assetSize?: number | null;
  checkedAt?: string;
  error: string | null;
}

export interface UpdateJobState {
  running: boolean;
  stage:
    | "idle"
    | "checking"
    | "downloading"
    | "verifying"
    | "installing"
    | "restarting"
    | "manual_install"
    | "done"
    | "error";
  targetVersion: string | null;
  assetName: string | null;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  message: string;
  manualCommand: string | null;
  downloadedPath: string | null;
  error: string | null;
  updatedAt: string;
}

const AUTO_CHECK_KEY = "tp_auto_check_updates";
const LAST_CHECK_AT_KEY = "tp_last_update_check_at";
const DISMISSED_VERSION_KEY = "tp_dismissed_update_version";
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

export const UPDATE_INFO_EVENT = "tp:update-info";

export function getAutoCheckUpdates(): boolean {
  try {
    const raw = localStorage.getItem(AUTO_CHECK_KEY);
    if (raw === "0" || raw === "false") return false;
  } catch {
    /* ignore */
  }
  return true;
}

export function setAutoCheckUpdates(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_CHECK_KEY, enabled ? "1" : "0");
  } catch {
    /* ignore */
  }
}

export function getDismissedUpdateVersion(): string | null {
  try {
    return localStorage.getItem(DISMISSED_VERSION_KEY);
  } catch {
    return null;
  }
}

export function dismissUpdateVersion(version: string): void {
  try {
    localStorage.setItem(DISMISSED_VERSION_KEY, version);
  } catch {
    /* ignore */
  }
}

let cachedVersionInfo: VersionCheckInfo | null = null;
let cachedUpdateJob: UpdateJobState | null = null;

export function getCachedVersionCheck(): VersionCheckInfo | null {
  return cachedVersionInfo;
}

export function getCachedUpdateJob(): UpdateJobState | null {
  return cachedUpdateJob;
}

export function setCachedUpdateJob(job: UpdateJobState | null): void {
  cachedUpdateJob = job;
}

function broadcastUpdateInfo(info: VersionCheckInfo): void {
  cachedVersionInfo = info;
  window.dispatchEvent(new CustomEvent<VersionCheckInfo>(UPDATE_INFO_EVENT, { detail: info }));
}

export async function fetchVersionCheck(): Promise<VersionCheckInfo> {
  try {
    const info = await fetchJson<VersionCheckInfo>("/api/version-check");
    try {
      localStorage.setItem(LAST_CHECK_AT_KEY, String(Date.now()));
    } catch {
      /* ignore */
    }
    broadcastUpdateInfo(info);
    return info;
  } catch {
    const fallback: VersionCheckInfo = {
      ok: false,
      currentVersion: getDesktopVersion(),
      latestVersion: null,
      hasUpdate: false,
      releaseUrl: "https://github.com/DoraJasmine/TokenPulse/releases",
      canAutoUpdate: false,
      error: "network_unreachable",
    };
    return fallback;
  }
}

export async function checkUpdatesOnStartup(): Promise<VersionCheckInfo | null> {
  if (!getAutoCheckUpdates()) return null;
  try {
    const last = Number(localStorage.getItem(LAST_CHECK_AT_KEY) || "0");
    if (Number.isFinite(last) && Date.now() - last < CHECK_INTERVAL_MS) {
      // Still query if we haven't checked in this session? Skip to stay gentle on GitHub API.
      return null;
    }
  } catch {
    /* ignore */
  }
  const info = await fetchVersionCheck();
  return info.ok ? info : null;
}

export async function startInAppUpdate(): Promise<UpdateJobState> {
  return fetchJson<UpdateJobState>("/api/update/start", { method: "POST" });
}

export async function fetchUpdateStatus(): Promise<UpdateJobState> {
  return fetchJson<UpdateJobState>("/api/update/status");
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
