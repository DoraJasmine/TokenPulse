export type DesktopPlatform = "windows" | "macos" | "linux" | "web";
export type LayoutPreference = "auto" | "sidebar" | "topbar";
export type ShellMode = "sidebar" | "topbar";

interface DmDesktopInjected {
  platform?: "windows" | "macos" | "linux";
  version?: string;
}

interface TauriInternals {
  invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
}

declare const __APP_VERSION__: string;

declare global {
  interface Window {
    __DM_DESKTOP__?: DmDesktopInjected;
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

const LAYOUT_STORAGE = "dm_layout_mode";
const SIDEBAR_STORAGE = "dm_sidebar_collapsed";

export function isDesktopRuntime(): boolean {
  return typeof window !== "undefined" && Boolean(window.__DM_DESKTOP__ || window.__TAURI_INTERNALS__);
}

export function getDesktopPlatform(): DesktopPlatform {
  if (typeof window === "undefined") return "web";
  if (window.__DM_DESKTOP__?.platform) return window.__DM_DESKTOP__.platform;
  if (window.__TAURI_INTERNALS__) {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes("mac")) return "macos";
    if (ua.includes("win")) return "windows";
    return "linux";
  }
  return "web";
}

export function getDesktopVersion(): string {
  if (typeof window !== "undefined" && window.__DM_DESKTOP__?.version) {
    return window.__DM_DESKTOP__.version;
  }
  return __APP_VERSION__;
}

export function loadLayoutPreference(): LayoutPreference {
  try {
    const raw = localStorage.getItem(LAYOUT_STORAGE);
    if (raw === "auto" || raw === "sidebar" || raw === "topbar") return raw;
  } catch {
    /* ignore */
  }
  return "auto";
}

export function saveLayoutPreference(pref: LayoutPreference): void {
  try {
    localStorage.setItem(LAYOUT_STORAGE, pref);
  } catch {
    /* ignore */
  }
}

export function resolveShellMode(pref: LayoutPreference): ShellMode {
  if (pref === "sidebar") return "sidebar";
  if (pref === "topbar") return "topbar";
  return isDesktopRuntime() ? "sidebar" : "topbar";
}

export function loadSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_STORAGE) === "1";
  } catch {
    return false;
  }
}

export function saveSidebarCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_STORAGE, collapsed ? "1" : "0");
  } catch {
    /* ignore */
  }
}

async function invokeWindow<T = void>(command: string, args: Record<string, unknown> = {}): Promise<T | null> {
  const internals = typeof window !== "undefined" ? window.__TAURI_INTERNALS__ : undefined;
  if (!internals?.invoke) return null;
  try {
    return await internals.invoke<T>(`plugin:window|${command}`, { label: "main", ...args });
  } catch {
    return null;
  }
}

export function desktopMinimize(): void {
  void invokeWindow("minimize");
}

export async function desktopToggleMaximize(): Promise<boolean> {
  await invokeWindow("toggle_maximize");
  const max = await invokeWindow<boolean>("is_maximized");
  return Boolean(max);
}

export async function desktopIsMaximized(): Promise<boolean> {
  const max = await invokeWindow<boolean>("is_maximized");
  return Boolean(max);
}

export function desktopClose(): void {
  void invokeWindow("close");
}

export function desktopStartDragging(): void {
  void invokeWindow("start_dragging");
}

export function desktopSetTitle(title: string): void {
  if (typeof document !== "undefined") {
    document.title = title;
  }
  if (isDesktopRuntime()) {
    void invokeWindow("set_title", { value: title });
  }
}

export async function desktopOpenExternal(url: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(url)) return false;
  const internals = typeof window !== "undefined" ? window.__TAURI_INTERNALS__ : undefined;
  if (internals?.invoke) {
    try {
      await internals.invoke("open_external_url", { url });
      return true;
    } catch {
      /* fallback below */
    }
  }
  window.open(url, "_blank", "noopener,noreferrer");
  return true;
}

export async function desktopGetAutostart(): Promise<boolean | null> {
  const internals = typeof window !== "undefined" ? window.__TAURI_INTERNALS__ : undefined;
  if (!internals?.invoke) return null;
  try {
    return Boolean(await internals.invoke<boolean>("get_autostart"));
  } catch {
    return null;
  }
}

export async function desktopSetAutostart(enabled: boolean): Promise<boolean> {
  const internals = typeof window !== "undefined" ? window.__TAURI_INTERNALS__ : undefined;
  if (!internals?.invoke) {
    throw new Error("仅桌面客户端支持开机自启动设置");
  }
  return Boolean(await internals.invoke<boolean>("set_autostart", { enabled }));
}
