import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";

export type Lang = "zh-CN" | "en";

const LANG_STORAGE = "dm_lang";

const DICT = {
  "zh-CN": {
    nav_usage: "用量",
    nav_quota: "额度",
    nav_sessions: "会话",
    nav_extensions: "拓展",
    nav_settings: "设置",
    readonly: "只读",
    live: "实时",
    connecting: "连接中",
    reconnecting: "重连中",
    sources_error_suffix: "个来源异常",
    service_status: "本地服务状态",
    service_url: "服务地址",
    live_channel: "实时通道",
    sse_connected: "SSE 已连接",
    last_scan: "最近扫描",
    fx_rate: "参考汇率",
    devices_and_sources: "设备与工具安装状态",
    device_local: "本机",
    device_wsl: "WSL",
    device_peer: "同步对端",
    device_available: "可用",
    device_offline: "离线",
    covered_by_sync: "由同步覆盖",
    rescan_now: "立即重扫",
    rescanning: "扫描中…",
    update_channel_title: "版本更新状态",
    update_channel_summary:
      "已接入 GitHub Releases 软件内更新（含 SHA-256 校验），可在「设置」页面检查并应用更新。",
    command_palette: "命令面板",
    command_placeholder: "搜索页面、工具或操作…",
    command_empty: "未找到匹配的命令",
    copy_filter_link: "复制筛选链接",
    link_copied: "已复制链接",
    switch_lang: "切换语言 (中/EN)",
    switch_currency: "切换币种 (CNY / USD)",
    cycle_theme: "切换主题 (暗色 / 亮色 / 系统)",
    status_ready: "就绪",
    status_readonly: "只读",
    status_unavailable: "未安装",
    status_pending: "待扫描",
    status_error: "异常",
    sessions_unit: "会话",
    all_devices: "全部设备",
    filter_devices: "筛选设备",
    service_unavailable_banner: "本地用量服务不可用，请确认 TokenPulse 后台进程正常运行。",
    meta_error_prefix: "元数据加载提示：",
  },
  en: {
    nav_usage: "Usage",
    nav_quota: "Quota",
    nav_sessions: "Sessions",
    nav_extensions: "Extensions",
    nav_settings: "Settings",
    readonly: "Read-only",
    live: "Live",
    connecting: "Connecting",
    reconnecting: "Reconnecting",
    sources_error_suffix: "source errors",
    service_status: "Local Service Status",
    service_url: "Server URL",
    live_channel: "Live Channel",
    sse_connected: "SSE Connected",
    last_scan: "Last Scan",
    fx_rate: "FX Rate",
    devices_and_sources: "Devices & Tool Sources",
    device_local: "Local",
    device_wsl: "WSL",
    device_peer: "Sync Peer",
    device_available: "Available",
    device_offline: "Offline",
    covered_by_sync: "Covered by sync",
    rescan_now: "Rescan Now",
    rescanning: "Scanning…",
    update_channel_title: "Update Channel",
    update_channel_summary:
      "In-app GitHub Releases updater enabled with SHA-256 verification. Check and install updates from Settings.",
    command_palette: "Command Palette",
    command_placeholder: "Search pages, tools, or actions…",
    command_empty: "No matching commands",
    copy_filter_link: "Copy Filter Link",
    link_copied: "Link Copied",
    switch_lang: "Switch Language (中/EN)",
    switch_currency: "Toggle Currency (CNY / USD)",
    cycle_theme: "Cycle Theme (Dark / Light / System)",
    status_ready: "Ready",
    status_readonly: "Read-only",
    status_unavailable: "Not installed",
    status_pending: "Pending",
    status_error: "Error",
    sessions_unit: "sessions",
    all_devices: "All Devices",
    filter_devices: "Filter devices",
    service_unavailable_banner:
      "Local usage service is unavailable. Make sure the TokenPulse daemon is running.",
    meta_error_prefix: "Metadata warning: ",
  },
} as const;

export type I18nKey = keyof (typeof DICT)["zh-CN"];

interface I18nContextValue {
  lang: Lang;
  setLang: (next: Lang) => void;
  toggleLang: () => void;
  t: (key: I18nKey) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function readInitialLang(): Lang {
  try {
    const saved = localStorage.getItem(LANG_STORAGE);
    if (saved === "zh-CN" || saved === "en") return saved;
  } catch {
    /* ignore */
  }
  return "zh-CN";
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(readInitialLang);

  useEffect(() => {
    document.documentElement.lang = lang === "en" ? "en" : "zh-Hans";
  }, [lang]);

  const setLang = useCallback((next: Lang) => {
    setLangState(next);
    try {
      localStorage.setItem(LANG_STORAGE, next);
    } catch {
      /* ignore */
    }
  }, []);

  const toggleLang = useCallback(() => {
    setLangState((prev) => {
      const next: Lang = prev === "zh-CN" ? "en" : "zh-CN";
      try {
        localStorage.setItem(LANG_STORAGE, next);
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const t = useCallback((key: I18nKey) => DICT[lang][key], [lang]);

  return (
    <I18nContext.Provider value={{ lang, setLang, toggleLang, t }}>
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used within I18nProvider");
  }
  return ctx;
}
