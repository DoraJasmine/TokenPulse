import { useEffect, useMemo, useRef, useState } from "react";
import type {
  CatalogEntry,
  CustomPrice,
  DeviceOptionMeta,
  SettingsResponse,
  WslDistrosResponse,
} from "../types";
import {
  fetchJson,
  fetchSettings,
  fetchWslDistros,
  isToolHiddenForDevice,
  saveAppSettings,
  savePricingSettings,
  saveUiSettings,
  saveWslSettings,
} from "../lib/api";
import {
  desktopGetAutostart,
  desktopSetAutostart,
  isDesktopRuntime,
  type LayoutPreference,
} from "../lib/desktop";
import { Button } from "../components/Button";
import { Input } from "../components/Input";
import { SegmentedTabs } from "../components/SegmentedControl";
import { SingleSelect } from "../components/FilterDropdown";
import { ProviderMark } from "../components/ProviderMark";
import { Switch } from "../components/Switch";
import {
  IconBlocks,
  IconCheck,
  IconClose,
  IconInfo,
  IconMonitor,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconShieldCheck,
  IconTrash,
} from "../components/Icons";
import type { SettingsSection } from "../lib/routing";
import { SyncSettingsPanel } from "../components/SyncSettingsPanel";
import { KimiAndBridgePanel } from "../components/KimiAndBridgePanel";
import { AboutPanel } from "../components/AboutPanel";
import { SettingRow } from "../components/SettingRow";
import {
  SettingsCard,
  SettingsNav,
  SettingsSectionHeader,
  type SettingsNavItem,
} from "../components/settings/SettingsLayout";

interface SettingsPageProps {
  devices: DeviceOptionMeta[];
  initialSection?: SettingsSection;
  onSectionChange?: (next: SettingsSection) => void;
  hideSideNav?: boolean;
  onOutdatedRemoteCountChange?: (count: number) => void;
  layoutPreference?: LayoutPreference;
  onLayoutPreferenceChange?: (next: LayoutPreference) => void;
  onPricingSaved: () => void;
}

interface EditablePriceRow {
  rowId: string;
  model: string;
  currency: "USD" | "CNY";
  input: string;
  output: string;
  cacheHit: string;
  cacheWrite: string;
  cacheWriteLong: string;
}

let nextPriceRowId = 1;
function makePriceRowId(): string {
  return `pr-${nextPriceRowId++}`;
}

interface ModelsDevPriceItem {
  id: string;
  name: string;
  provider: string;
  providerName: string;
  inputUsd: number | null;
  outputUsd: number | null;
  contextLimit: number | null;
}

function toEditable(row: CustomPrice): EditablePriceRow {
  return {
    rowId: makePriceRowId(),
    model: row.model,
    currency: row.currency?.toUpperCase() === "CNY" ? "CNY" : "USD",
    input: row.input != null ? String(row.input) : "",
    output: row.output != null ? String(row.output) : "",
    cacheHit: row.cacheHit != null ? String(row.cacheHit) : "",
    cacheWrite: row.cacheWrite != null ? String(row.cacheWrite) : "",
    cacheWriteLong: row.cacheWriteLong != null ? String(row.cacheWriteLong) : "",
  };
}

const rateFields = ["input", "output", "cacheHit", "cacheWrite", "cacheWriteLong"] as const;
const rateLabels = {
  input: "输入",
  output: "输出",
  cacheHit: "缓存读",
  cacheWrite: "缓存写",
  cacheWriteLong: "长缓存",
};

function parseOptionalRate(raw: string): { ok: true; value: number | null } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) return { ok: false };
  return { ok: true, value: n };
}

const SECTION_NAV: {
  id: SettingsSection;
  label: string;
  icon: typeof IconSettings;
}[] = [
  { id: "general", label: "通用与外观", icon: IconSettings },
  { id: "prices", label: "模型定价", icon: IconMonitor },
  { id: "tools", label: "工具与数据源", icon: IconBlocks },
  { id: "sync", label: "多设备与远程", icon: IconRefresh },
  { id: "integrations", label: "CC Switch 桥接", icon: IconCheck },
  { id: "about", label: "关于", icon: IconInfo },
];

export function SettingsPage({
  devices,
  initialSection = "general",
  onSectionChange,
  hideSideNav = false,
  onOutdatedRemoteCountChange,
  layoutPreference = "auto",
  onLayoutPreferenceChange,
  onPricingSaved,
}: SettingsPageProps) {
  const [section, setSectionState] = useState<SettingsSection>(initialSection);

  useEffect(() => {
    setSectionState(initialSection);
  }, [initialSection]);

  const setSection = (next: SettingsSection) => {
    setSectionState(next);
    onSectionChange?.(next);
  };

  const [visibilityDevice, setVisibilityDevice] = useState<string>("local");
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const locked = !settings || settings.readOnly;
  const [wslInfo, setWslInfo] = useState<WslDistrosResponse | null>(null);
  const [wslProbing, setWslProbing] = useState(false);
  const [wslError, setWslError] = useState<string | null>(null);
  const wslAttemptedRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [fxRateInput, setFxRateInput] = useState("6.67");
  const [scanIntervalInput, setScanIntervalInput] = useState("300");
  const [copyFeedback, setCopyFeedback] = useState("");
  const [invalidField, setInvalidField] = useState<string | null>(null);
  const [includeWsl, setIncludeWsl] = useState(false);
  const [skipSyncedDistros, setSkipSyncedDistros] = useState(true);
  const [selectedDistros, setSelectedDistros] = useState<string[]>([]);
  const [rows, setRows] = useState<EditablePriceRow[]>([]);
  const [modelAliases, setModelAliases] = useState<Record<string, string>>({});
  const [newAliasKey, setNewAliasKey] = useState("");
  const [newAliasTarget, setNewAliasTarget] = useState("");
  const [hiddenTools, setHiddenTools] = useState<string[]>([]);
  const [workspaceAliases, setWorkspaceAliases] = useState<Record<string, string>>({});
  const [newWsKey, setNewWsKey] = useState("");
  const [newWsAlias, setNewWsAlias] = useState("");
  const [catalogSearch, setCatalogSearch] = useState("");
  const [settingsNonce, setSettingsNonce] = useState(0);
  const [modelsDevNonce, setModelsDevNonce] = useState(0);
  const [modelsDevQuery, setModelsDevQuery] = useState("");
  const [modelsDevPrices, setModelsDevPrices] = useState<ModelsDevPriceItem[]>([]);
  const [saving, setSaving] = useState(false);
  const [wslSaving, setWslSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(
    null,
  );

  const [outdatedRemoteCount, setOutdatedRemoteCount] = useState(0);
  const desktopMode = isDesktopRuntime();
  const [autostartEnabled, setAutostartEnabled] = useState<boolean | null>(null);
  const [autostartSaving, setAutostartSaving] = useState(false);

  useEffect(() => {
    if (!desktopMode) return;
    let active = true;
    void desktopGetAutostart().then((val) => {
      if (active) setAutostartEnabled(val);
    });
    const onAutostartChanged = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail === "boolean") setAutostartEnabled(detail);
    };
    window.addEventListener("dm:autostart", onAutostartChanged);
    return () => {
      active = false;
      window.removeEventListener("dm:autostart", onAutostartChanged);
    };
  }, [desktopMode]);

  const handleToggleAutostart = async (next: boolean) => {
    setAutostartSaving(true);
    setSaveFeedback(null);
    try {
      const saved = await desktopSetAutostart(next);
      setAutostartEnabled(saved);
      setSaveFeedback({ kind: "ok", text: saved ? "已开启开机自启动" : "已关闭开机自启动" });
    } catch (err) {
      setSaveFeedback({
        kind: "err",
        text: err instanceof Error ? err.message : "设置开机自启动失败",
      });
    } finally {
      setAutostartSaving(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    fetchJson<{ outdatedPeerCount?: number }>("/api/remote-node", { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted && typeof res.outdatedPeerCount === "number") {
          setOutdatedRemoteCount(res.outdatedPeerCount);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  useEffect(() => {
    onOutdatedRemoteCountChange?.(outdatedRemoteCount);
  }, [outdatedRemoteCount, onOutdatedRemoteCountChange]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    fetchSettings(controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setSettings(res);
          setFxRateInput(String(res.fxRate));
          setScanIntervalInput(String(res.scanIntervalSec ?? res.app?.scanIntervalSec ?? 300));
          setIncludeWsl(Boolean(res.includeWsl));
          setSkipSyncedDistros(res.skipSyncedDistros ?? res.app?.skipSyncedDistros ?? true);
          setSelectedDistros(res.wslDistros ?? res.app?.wslDistros ?? []);
          setRows((res.customPrices ?? []).map(toEditable));
          setModelAliases(res.modelAliases ?? {});
          setHiddenTools(res.hiddenTools ?? []);
          setWorkspaceAliases(res.workspaceAliases ?? {});
          setLoading(false);
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "加载设置失败");
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [settingsNonce]);

  useEffect(() => {
    if (section !== "prices") return undefined;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const sp = new URLSearchParams({ limit: "30" });
      if (modelsDevQuery.trim()) sp.set("q", modelsDevQuery.trim());
      fetchJson<{ items?: ModelsDevPriceItem[] }>(
        `/api/kimi-config/catalog/prices?${sp.toString()}`,
        { signal: controller.signal },
      )
        .then((res) => {
          if (!controller.signal.aborted) setModelsDevPrices(res.items ?? []);
        })
        .catch(() => {});
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [section, modelsDevQuery, modelsDevNonce]);

  const probeWsl = async () => {
    setWslProbing(true);
    setWslError(null);
    try {
      const info = await fetchWslDistros();
      setWslInfo(info);
    } catch (err: unknown) {
      setWslError(err instanceof Error ? `探测 WSL 发行版失败：${err.message}` : "探测 WSL 发行版失败");
    } finally {
      setWslProbing(false);
    }
  };

  useEffect(() => {
    if (section === "tools" && !wslInfo && !wslProbing && !wslAttemptedRef.current) {
      wslAttemptedRef.current = true;
      void probeWsl();
    }
  }, [section, wslInfo, wslProbing]);

  const filteredCatalog = useMemo(() => {
    const list = settings?.catalog ?? [];
    const q = catalogSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter((entry) => entry.id.toLowerCase().includes(q));
  }, [settings, catalogSearch]);

  const addEmptyRow = () => {
    setRows((prev) => [
      ...prev,
      {
        rowId: makePriceRowId(),
        model: "",
        currency: "USD",
        input: "",
        output: "",
        cacheHit: "",
        cacheWrite: "",
        cacheWriteLong: "",
      },
    ]);
  };

  const overrideCatalogEntry = (entry: CatalogEntry) => {
    if (rows.some((r) => r.model.trim() === entry.id)) {
      setSaveFeedback({
        kind: "ok",
        text: `${entry.id} 已在上方自定义价格覆盖表中，可直接编辑`,
      });
      return;
    }
    setRows((prev) => [
      ...prev,
      {
        rowId: makePriceRowId(),
        model: entry.id,
        currency: entry.currency.toUpperCase() === "CNY" ? "CNY" : "USD",
        input: String(entry.input),
        output: String(entry.output),
        cacheHit: String(entry.cacheHit),
        cacheWrite: entry.cacheWrite != null ? String(entry.cacheWrite) : "",
        cacheWriteLong: entry.cacheWriteLong != null ? String(entry.cacheWriteLong) : "",
      },
    ]);
    setSaveFeedback({
      kind: "ok",
      text: `已将 ${entry.id} 加入上方自定义价格草稿，点击「保存定价」后生效`,
    });
  };

  const importModelsDevPrice = (item: ModelsDevPriceItem) => {
    if (rows.some((r) => r.model.trim() === item.id)) {
      setSaveFeedback({
        kind: "ok",
        text: `${item.id} 已在上方自定义价格列表中，可直接编辑`,
      });
      return;
    }
    setRows((prev) => [
      ...prev,
      {
        rowId: makePriceRowId(),
        model: item.id,
        currency: "USD",
        input: item.inputUsd != null ? String(item.inputUsd) : "",
        output: item.outputUsd != null ? String(item.outputUsd) : "",
        cacheHit: "",
        cacheWrite: "",
        cacheWriteLong: "",
      },
    ]);
    setSaveFeedback({
      kind: "ok",
      text: `已将 ${item.id}（USD）加入上方自定义价格草稿，点击「保存定价」后生效`,
    });
  };

  const addModelAliasDraft = () => {
    const k = newAliasKey.trim();
    const v = newAliasTarget.trim();
    if (!k || !v || locked) return;
    setModelAliases((prev) => ({ ...prev, [k]: v }));
    setNewAliasKey("");
    setNewAliasTarget("");
    setSaveFeedback({
      kind: "ok",
      text: `已添加模型显示别名草稿（${k} → ${v}），点击「保存定价」后生效`,
    });
  };

  const removeModelAliasDraft = (key: string) => {
    if (locked) return;
    setModelAliases((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const updateRow = (index: number, patch: Partial<EditablePriceRow>) => {
    setRows((prev) => prev.map((row, idx) => (idx === index ? { ...row, ...patch } : row)));
  };

  const removeRow = (index: number) => {
    setRows((prev) => prev.filter((_, idx) => idx !== index));
  };

  const deviceList = useMemo(
    () =>
      devices.length > 0
        ? devices.map((d) => ({ ...d, label: d.id === "local" ? "本机" : d.label }))
        : [{ id: "local", label: "本机", kind: "local" as const, available: true }],
    [devices],
  );
  const activeVisibilityDevice = deviceList.some((d) => d.id === visibilityDevice)
    ? visibilityDevice
    : "local";

  const toggleHiddenTool = async (toolId: string, visible: boolean) => {
    if (locked) return;
    const dev = activeVisibilityDevice;
    const scopedKey = `${dev}:${toolId}`;
    const prevHidden = hiddenTools;
    const nextHidden = visible
      ? prevHidden.filter((id) => id !== scopedKey && (dev !== "local" || id !== toolId))
      : [...prevHidden.filter((id) => id !== scopedKey), scopedKey];
    setHiddenTools(nextHidden);
    try {
      await saveUiSettings({ hiddenTools: nextHidden, workspaceAliases });
      onPricingSaved();
    } catch (err: unknown) {
      setHiddenTools(prevHidden);
      setSaveFeedback({
        kind: "err",
        text: err instanceof Error ? `更新工具显示状态失败：${err.message}` : "更新工具显示状态失败",
      });
    }
  };

  const handleApplyWsl = async (
    nextEnabled: boolean,
    nextDistros: string[],
    nextSkipSynced = skipSyncedDistros,
    reason?: string,
  ) => {
    if (locked) return;
    setWslSaving(true);
    setSaveFeedback(null);
    try {
      const res = await saveWslSettings({
        includeWsl: nextEnabled,
        wslDistros: nextDistros,
        skipSyncedDistros: nextSkipSynced,
      });
      setIncludeWsl(nextEnabled);
      setSkipSyncedDistros(res.app.skipSyncedDistros ?? nextSkipSynced);
      setSelectedDistros(res.app.wslDistros);
      setSettings((prev) =>
        prev
          ? {
              ...prev,
              includeWsl: nextEnabled,
              skipSyncedDistros: res.app.skipSyncedDistros ?? nextSkipSynced,
              wslDistros: res.app.wslDistros,
              sources: res.sources,
            }
          : prev,
      );
      setSaveFeedback({
        kind: "ok",
        text:
          reason ??
          (nextEnabled
            ? "已热启用 WSL 扫描并触发后台增量扫描"
            : "已热关闭 WSL 扫描，恢复仅扫描本机目录"),
      });
      onPricingSaved();
    } catch (err: unknown) {
      setSaveFeedback({
        kind: "err",
        text: err instanceof Error ? `更新 WSL 设置失败：${err.message}` : "更新 WSL 设置失败",
      });
    } finally {
      setWslSaving(false);
    }
  };

  const addWorkspaceAlias = async () => {
    const key = newWsKey.trim();
    const alias = newWsAlias.trim();
    if (!key || !alias || locked) return;
    const prevAliases = workspaceAliases;
    const nextAliases = { ...prevAliases, [key]: alias };
    setWorkspaceAliases(nextAliases);
    try {
      await saveUiSettings({ hiddenTools, workspaceAliases: nextAliases });
      setNewWsKey("");
      setNewWsAlias("");
      setSaveFeedback({ kind: "ok", text: `已设置工作区别名：${key} → ${alias}` });
      onPricingSaved();
    } catch (err: unknown) {
      setWorkspaceAliases(prevAliases);
      setSaveFeedback({
        kind: "err",
        text: err instanceof Error ? `保存工作区别名失败：${err.message}` : "保存工作区别名失败",
      });
    }
  };

  const removeWorkspaceAlias = async (key: string) => {
    if (locked) return;
    const prevAliases = workspaceAliases;
    const nextAliases = { ...prevAliases };
    delete nextAliases[key];
    setWorkspaceAliases(nextAliases);
    try {
      await saveUiSettings({ hiddenTools, workspaceAliases: nextAliases });
      setSaveFeedback({ kind: "ok", text: `已移除工作区别名：${key}` });
      onPricingSaved();
    } catch (err: unknown) {
      setWorkspaceAliases(prevAliases);
      setSaveFeedback({
        kind: "err",
        text: err instanceof Error ? `移除工作区别名失败：${err.message}` : "移除工作区别名失败",
      });
    }
  };

  function fieldProps(id: string) {
    return {
      id,
      invalid: invalidField === id,
      onInput: invalidField === id ? () => setInvalidField(null) : undefined,
    };
  }

  function rejectField(id: string, text: string) {
    setInvalidField(id);
    setSaveFeedback({ kind: "err", text });
    document.getElementById(id)?.focus();
  }

  const handleSaveGeneral = async () => {
    if (locked || saving) return;
    const scanSec = Math.round(Number(scanIntervalInput));
    if (!Number.isFinite(scanSec) || scanSec < 15 || scanSec > 3600) {
      return rejectField("dm-scan-interval", "兜底全量巡检间隔需在 15 ~ 3600 秒之间");
    }
    setSaving(true);
    setSaveFeedback(null);
    try {
      await saveAppSettings({ scanIntervalSec: scanSec });
      setSettings((prev) => (prev ? { ...prev, scanIntervalSec: scanSec } : prev));
      setSaveFeedback({ kind: "ok", text: "通用参数已保存并即时生效" });
      onPricingSaved();
    } catch (err: unknown) {
      setSaveFeedback({
        kind: "err",
        text: err instanceof Error ? `保存失败：${err.message}` : "保存配置失败",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleSavePricing = async () => {
    if (locked || saving) return;
    const fx = Number(fxRateInput);
    if (!Number.isFinite(fx) || fx <= 0 || fx > 1000) {
      return rejectField("dm-fx-rate", "汇率必须为 0 ~ 1000 之间的有效数字");
    }
    const cleaned: CustomPrice[] = [];
    const seenModels = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const model = row.model.trim();
      const hasRateInput = rateFields.some((field) => row[field].trim());
      if (!model) {
        if (hasRateInput) {
          return rejectField(`${row.rowId}-model`, `第 ${i + 1} 行已填写单价，请补充模型名 / 规则 ID`);
        }
        continue;
      }
      if (seenModels.has(model)) {
        return rejectField(`${row.rowId}-model`, `自定义价格中存在重复的模型 ID：${model}`);
      }
      seenModels.add(model);
      const price: CustomPrice = { model, currency: row.currency };
      for (const field of rateFields) {
        const rate = parseOptionalRate(row[field]);
        if (!rate.ok) {
          return rejectField(`${row.rowId}-${field}`, `模型「${model}」的${rateLabels[field]}单价无效，请输入大于等于 0 的数字或留空`);
        }
        price[field] = rate.value;
      }
      cleaned.push(price);
    }
    setSaving(true);
    setSaveFeedback(null);
    try {
      await savePricingSettings({
        fxRate: fx,
        customPrices: cleaned,
        modelAliases,
      });
      setRows(cleaned.map(toEditable));
      setSettings((prev) =>
        prev ? { ...prev, fxRate: fx, customPrices: cleaned, modelAliases } : prev,
      );
      setSaveFeedback({
        kind: "ok",
        text: "已保存汇率、模型定价与显示别名，所有页面费用已按新规则实时重算",
      });
      onPricingSaved();
    } catch (err: unknown) {
      setSaveFeedback({
        kind: "err",
        text: err instanceof Error ? `保存失败：${err.message}` : "保存定价失败",
      });
    } finally {
      setSaving(false);
    }
  };

  if (loading && !settings) {
    return (
      <div className="space-y-4">
        <div className="skeleton h-12 w-full" />
        <div className="skeleton h-64 w-full" />
      </div>
    );
  }

  if (!settings) {
    return (
      <div role="alert" className="flex items-center gap-3 rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive">
        {error || "加载设置失败"}
        <Button
          onClick={() => setSettingsNonce((n) => n + 1)}
        >
          重试
        </Button>
      </div>
    );
  }

  const navItems: SettingsNavItem[] = SECTION_NAV.map(({ id, label, icon }) => ({
    id,
    label,
    icon,
    badge:
      id === "sync" && outdatedRemoteCount > 0 ? (
        <span className="num rounded bg-warning/15 px-1.5 py-px text-[10px] font-medium text-warning">
          {outdatedRemoteCount}
        </span>
      ) : undefined,
  }));

  const pricingSaveButton = (
    <Button
      variant="primary"
      size="lg"
      disabled={saving || locked}
      onClick={() => void handleSavePricing()}
    >
      <IconCheck size={13} />
      <span>{saving ? "保存中…" : "保存定价"}</span>
    </Button>
  );

  const tableHeadCls =
    "border-b border-border/60 bg-[hsl(var(--table-head))] text-left text-[11px] text-muted-foreground";

  return (
    <div className="tp-settings pb-10">
      <div className="tp-settings-frame" data-nav={!hideSideNav || undefined}>
        {/* In-page navigation only when the app shell does not already list the sections. */}
        {!hideSideNav ? (
          <SettingsNav
            items={navItems}
            value={section}
            onChange={(next) => {
              setSection(next);
              setSaveFeedback(null);
            }}
          />
        ) : null}

        <div className="tp-settings-content">
          {settings?.readOnly ? (
            <div className="rounded-lg bg-warning/10 px-4 py-2.5 text-xs text-warning">
              当前连接处于只读模式（旧版兼容账本或只读实例），所有写入与配置修改均已禁用。
            </div>
          ) : null}

          {saveFeedback ? (
            <div
              role={saveFeedback.kind === "ok" ? "status" : "alert"}
              className="sticky top-14 z-20 flex items-center justify-between gap-3 rounded-lg bg-popover px-3.5 py-2.5 text-xs shadow-panel [.shell-sidebar_&]:top-2"
            >
              <span className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    saveFeedback.kind === "ok" ? "bg-success" : "bg-destructive"
                  }`}
                />
                <span
                  className={`num ${saveFeedback.kind === "ok" ? "text-foreground" : "text-destructive"}`}
                >
                  {saveFeedback.text}
                </span>
              </span>
              <button
                type="button"
                aria-label="关闭提示"
                onClick={() => setSaveFeedback(null)}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
              >
                <IconClose size={12} />
              </button>
            </div>
          ) : null}

          {/* Section 1: General & Appearance */}
          {section === "general" ? (
            <>
              <SettingsSectionHeader
                title="通用与外观"
                description="客户端布局、后台巡检频率与本地数据位置。修改后即时生效。"
              />

              {onLayoutPreferenceChange || desktopMode ? (
                <SettingsCard title="外观与启动">
                  <div className="divide-y divide-border/50">
                    {onLayoutPreferenceChange ? (
                      <SettingRow
                        title="界面布局"
                        description="桌面客户端默认使用左侧分组侧边栏，浏览器默认使用顶栏导航。"
                        control={
                          <SegmentedTabs<LayoutPreference>
                            ariaLabel="界面布局"
                            value={layoutPreference}
                            onChange={onLayoutPreferenceChange}
                            options={[
                              { value: "auto", label: "自动适配" },
                              { value: "sidebar", label: "桌面侧边栏" },
                              { value: "topbar", label: "Web 顶栏" },
                            ]}
                          />
                        }
                      />
                    ) : null}
                    {desktopMode ? (
                      <SettingRow
                        title="开机自启动"
                        description="登录系统时自动在后台托盘启动 TokenPulse，与系统托盘菜单状态实时同步。"
                        control={
                          <Switch
                            checked={Boolean(autostartEnabled)}
                            disabled={autostartSaving || autostartEnabled === null}
                            onCheckedChange={(on) => void handleToggleAutostart(on)}
                            aria-label="开机自启动"
                          />
                        }
                      />
                    ) : null}
                  </div>
                </SettingsCard>
              ) : null}

              <SettingsCard title="数据采集">
                <div className="divide-y divide-border/50">
                  <SettingRow
                    title="兜底全量巡检间隔"
                    htmlFor="dm-scan-interval"
                    description="日常依靠文件监听实时增量采集；此间隔只用于周期性兜底校验，范围 15–3600 秒。"
                    control={
                      (() => {
                        const baselineScan = String(
                          settings?.scanIntervalSec ?? settings?.app?.scanIntervalSec ?? 300,
                        );
                        const scanDirty = scanIntervalInput.trim() !== baselineScan;
                        return (
                          <>
                            <div className="relative">
                              <Input
                                inputSize="lg"
                                {...fieldProps("dm-scan-interval")}
                                type="number"
                                inputMode="numeric"
                                step="15"
                                min="15"
                                max="3600"
                                value={scanIntervalInput}
                                disabled={locked}
                                onChange={(e) => setScanIntervalInput(e.target.value)}
                                className="num w-24 pr-7 text-right"
                              />
                              <span
                                aria-hidden="true"
                                className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-muted-foreground"
                              >
                                秒
                              </span>
                            </div>
                            {scanDirty ? (
                              <Button
                                variant="primary"
                                size="lg"
                                disabled={saving || locked}
                                onClick={() => void handleSaveGeneral()}
                              >
                                <span>{saving ? "保存中…" : "保存更改"}</span>
                              </Button>
                            ) : (
                              <span className="px-1 text-[11px] text-muted-foreground">
                                已同步
                              </span>
                            )}
                          </>
                        );
                      })()
                    }
                  />
                  <SettingRow
                    title="本地数据目录"
                    description={
                      <>
                        <span className="block">SQLite 账本与本地配置的存放位置。</span>
                        <span className="mt-0.5 block break-all font-mono text-[11px] text-foreground/80">
                          {settings?.dataDir || "—"}
                        </span>
                      </>
                    }
                    control={
                      settings?.dataDir ? (
                        <>
                          <span aria-live="polite" className="text-[11px] text-muted-foreground">
                            {copyFeedback}
                          </span>
                          <Button
                            variant="surface"
                            size="lg"
                            onClick={async () => {
                              try {
                                await navigator.clipboard.writeText(settings.dataDir);
                                setCopyFeedback("已复制");
                              } catch {
                                setCopyFeedback("复制失败，请手动复制路径");
                              }
                              window.setTimeout(() => setCopyFeedback(""), 2500);
                            }}
                          >
                            复制路径
                          </Button>
                        </>
                      ) : null
                    }
                  />
                </div>
              </SettingsCard>
            </>
          ) : null}

          {/* Section 2: Pricing */}
          {section === "prices" ? (
            <>
              <SettingsSectionHeader
                title="模型定价与汇率"
                description="费用在查询时按账本实时重算；修改汇率或单价后立即生效。单价单位为每百万 Token。"
                actions={pricingSaveButton}
              />

              <SettingsCard title="汇率">
                <SettingRow
                  title="参考汇率"
                  htmlFor="dm-fx-rate"
                  description="把美元计价模型的费用换算为人民币展示（1 USD = ? CNY）。"
                  control={
                    <Input
                      inputSize="lg"
                      {...fieldProps("dm-fx-rate")}
                      type="number"
                      inputMode="decimal"
                      step="0.01"
                      min="0.01"
                      value={fxRateInput}
                      disabled={locked}
                      onChange={(e) => setFxRateInput(e.target.value)}
                      className="w-28 text-right"
                    />
                  }
                />
              </SettingsCard>

              <SettingsCard
                title={
                  <>
                    自定义价格覆盖
                    <span className="num ml-1.5 font-normal text-muted-foreground">{rows.length}</span>
                  </>
                }
                description="优先级高于内置价目表，支持精确模型 ID 或规则前缀。"
                actions={
                  <Button variant="surface" disabled={locked} onClick={addEmptyRow}>
                    <IconPlus size={13} />
                    <span>新增一行</span>
                  </Button>
                }
                flush={rows.length > 0}
              >
                {rows.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">
                    当前全部使用内置参考价。可点击「新增一行」，或从下方目录一键覆盖 / 导入。
                  </p>
                ) : (
                  <div className="overflow-x-auto has-[[aria-expanded=true]]:pb-20">
                    <table className="w-full border-collapse text-xs">
                      <thead className={tableHeadCls}>
                        <tr>
                          <th className="py-2 pl-4 pr-2 font-medium">模型名 / 规则 ID</th>
                          <th className="w-20 px-1.5 py-2 font-medium">币种</th>
                          <th className="w-20 px-1.5 py-2 text-right font-medium">输入 /M</th>
                          <th className="w-20 px-1.5 py-2 text-right font-medium">输出 /M</th>
                          <th className="w-20 px-1.5 py-2 text-right font-medium">缓存读 /M</th>
                          <th className="w-20 px-1.5 py-2 text-right font-medium">缓存写 /M</th>
                          <th className="w-20 px-1.5 py-2 text-right font-medium">长缓存 /M</th>
                          <th className="w-10 py-2 pl-1.5 pr-3">
                            <span className="sr-only">操作</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/50">
                        {rows.map((row, idx) => (
                          <tr key={row.rowId}>
                            <td className="py-1.5 pl-4 pr-2">
                              <Input
                                inputSize="md"
                                mono
                                type="text"
                                disabled={locked}
                                {...fieldProps(`${row.rowId}-model`)}
                                aria-label={`自定义价格第 ${idx + 1} 行 模型名 / 规则 ID`}
                                spellCheck={false}
                                autoComplete="off"
                                value={row.model}
                                placeholder="如 claude-sonnet-4-5…"
                                onChange={(e) => updateRow(idx, { model: e.target.value })}
                                className="w-full"
                              />
                            </td>
                            <td className="px-1.5 py-1.5">
                              <SingleSelect
                                ariaLabel={`自定义价格第 ${idx + 1} 行 币种`}
                                disabled={locked}
                                value={row.currency}
                                onChange={(next) =>
                                  updateRow(idx, {
                                    currency: next === "CNY" ? "CNY" : "USD",
                                  })
                                }
                                className="w-full min-w-[72px]"
                                options={[
                                  { value: "USD", label: "USD" },
                                  { value: "CNY", label: "CNY" },
                                ]}
                              />
                            </td>
                            {rateFields.map((field) => (
                              <td key={field} className="px-1.5 py-1.5">
                                <Input
                                  inputSize="md"
                                  type="number"
                                  inputMode="decimal"
                                  step="0.01"
                                  min="0"
                                  disabled={locked}
                                  {...fieldProps(`${row.rowId}-${field}`)}
                                  aria-label={`自定义价格第 ${idx + 1} 行 ${rateLabels[field]} /M`}
                                  value={row[field]}
                                  placeholder="—"
                                  onChange={(e) => updateRow(idx, { [field]: e.target.value })}
                                  className="w-full text-right"
                                />
                              </td>
                            ))}
                            <td className="py-1.5 pl-1.5 pr-3 text-right">
                              <button
                                type="button"
                                aria-label={`删除第 ${idx + 1} 行`}
                                disabled={locked}
                                onClick={() => removeRow(idx)}
                                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-40"
                              >
                                <IconTrash size={13} />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </SettingsCard>

              <SettingsCard
                title={
                  <>
                    模型显示别名
                    <span className="num ml-1.5 font-normal text-muted-foreground">
                      {Object.keys(modelAliases).length}
                    </span>
                  </>
                }
                description="把冗长或内部模型 ID 映射为易读的展示名；与定价一起通过「保存定价」落盘。"
              >
                <div className="grid gap-2 py-3 sm:grid-cols-[1.3fr_1fr_auto]">
                  <Input
                    inputSize="lg"
                    mono
                    type="text"
                    aria-label="原始模型 ID"
                    spellCheck={false}
                    autoComplete="off"
                    disabled={locked}
                    value={newAliasKey}
                    onChange={(e) => setNewAliasKey(e.target.value)}
                    placeholder="原始模型 ID，如 claude-sonnet-4-5-20250929…"
                  />
                  <Input
                    inputSize="lg"
                    type="text"
                    aria-label="模型显示名称"
                    spellCheck={false}
                    autoComplete="off"
                    disabled={locked}
                    value={newAliasTarget}
                    onChange={(e) => setNewAliasTarget(e.target.value)}
                    placeholder="显示名称，如 Sonnet 4.5…"
                  />
                  <Button
                    variant="surface"
                    size="lg"
                    disabled={locked || !newAliasKey.trim() || !newAliasTarget.trim()}
                    onClick={addModelAliasDraft}
                  >
                    <IconPlus size={13} />
                    <span>添加别名</span>
                  </Button>
                </div>
                {Object.keys(modelAliases).length > 0 ? (
                  <ul className="divide-y divide-border/50 border-t border-border/50">
                    {Object.entries(modelAliases).map(([modelKey, display]) => (
                      <AliasRow
                        key={modelKey}
                        primary={display}
                        secondary={modelKey}
                        removeLabel={`移除模型别名 ${modelKey}`}
                        onRemove={settings?.readOnly ? undefined : () => removeModelAliasDraft(modelKey)}
                      />
                    ))}
                  </ul>
                ) : null}
              </SettingsCard>

              <SettingsCard
                title="models.dev 价格目录"
                description="检索本地缓存的 models.dev 美元参考价，一键导入到自定义价格。"
                actions={
                  <>
                    <Input
                      inputSize="md"
                      leadingIcon={<IconSearch size={13} />}
                      wrapperClassName="w-52"
                      type="search"
                      value={modelsDevQuery}
                      onChange={(e) => setModelsDevQuery(e.target.value)}
                      aria-label="搜索模型或提供商"
                      spellCheck={false}
                      autoComplete="off"
                      placeholder="搜索模型或提供商…"
                    />
                    <Button
                      variant="surface"
                      disabled={locked}
                      onClick={async () => {
                        try {
                          await fetchJson("/api/kimi-config/catalog/refresh", { method: "POST" });
                          setModelsDevNonce((n) => n + 1);
                          setSaveFeedback({ kind: "ok", text: "已刷新 models.dev 模型价格目录" });
                        } catch (err: unknown) {
                          setSaveFeedback({
                            kind: "err",
                            text: `刷新目录失败：${err instanceof Error ? err.message : "网络不可达"}`,
                          });
                        }
                      }}
                    >
                      <IconRefresh size={13} />
                      <span>刷新目录</span>
                    </Button>
                  </>
                }
                flush={modelsDevPrices.length > 0}
              >
                {modelsDevPrices.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">
                    暂无匹配条目。点击「刷新目录」同步最新 models.dev 价目。
                  </p>
                ) : (
                  <div className="max-h-60 overflow-auto overscroll-contain">
                    <table className="w-full border-collapse text-xs">
                      <thead className={`sticky top-0 ${tableHeadCls}`}>
                        <tr>
                          <th className="py-2 pl-4 pr-2 font-medium">模型 ID</th>
                          <th className="px-2 py-2 font-medium">提供商</th>
                          <th className="px-2 py-2 text-right font-medium">输入 ($/M)</th>
                          <th className="px-2 py-2 text-right font-medium">输出 ($/M)</th>
                          <th className="py-2 pl-2 pr-4 text-right font-medium">
                            <span className="sr-only">操作</span>
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/50">
                        {modelsDevPrices.map((item) => (
                          <tr key={`${item.provider}:${item.id}`} className="h-9 hover:bg-foreground/[0.03]">
                            <td className="py-1 pl-4 pr-2 font-mono text-foreground" translate="no">
                              {item.id}
                            </td>
                            <td className="px-2 py-1 text-muted-foreground">{item.providerName}</td>
                            <td className="num px-2 py-1 text-right text-foreground">
                              {item.inputUsd ?? "—"}
                            </td>
                            <td className="num px-2 py-1 text-right text-foreground">
                              {item.outputUsd ?? "—"}
                            </td>
                            <td className="py-1 pl-2 pr-4 text-right">
                              <Button
                                size="sm"
                                disabled={locked}
                                onClick={() => importModelsDevPrice(item)}
                              >
                                导入
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </SettingsCard>

              <SettingsCard
                title={
                  <>
                    内置参考价目表
                    <span className="num ml-1.5 font-normal text-muted-foreground">
                      {settings?.catalog.length ?? 0}
                    </span>
                  </>
                }
                description="随版本内置的定价规则；点击「覆盖」复制到自定义价格后再修改。"
                actions={
                  <Input
                    inputSize="md"
                    leadingIcon={<IconSearch size={13} />}
                    wrapperClassName="w-52"
                    type="search"
                    value={catalogSearch}
                    onChange={(e) => setCatalogSearch(e.target.value)}
                    aria-label="筛选模型 ID"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="筛选模型 ID…"
                  />
                }
                flush
              >
                <div className="max-h-80 overflow-auto overscroll-contain">
                  <table className="w-full border-collapse text-xs">
                    <thead className={`sticky top-0 ${tableHeadCls}`}>
                      <tr>
                        <th className="py-2 pl-4 pr-2 font-medium">定价规则 ID</th>
                        <th className="px-2 py-2 font-medium">币种</th>
                        <th className="px-2 py-2 text-right font-medium">输入 /M</th>
                        <th className="px-2 py-2 text-right font-medium">输出 /M</th>
                        <th className="px-2 py-2 text-right font-medium">缓存读 /M</th>
                        <th className="px-2 py-2 text-right font-medium">缓存写 /M</th>
                        <th className="py-2 pl-2 pr-4 text-right font-medium">
                          <span className="sr-only">操作</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50">
                      {filteredCatalog.map((entry) => (
                        <tr key={entry.id} className="h-9 hover:bg-foreground/[0.03]">
                          <td className="py-1 pl-4 pr-2 font-mono text-foreground" translate="no">
                            <span>{entry.id}</span>
                            {entry.estimated ? (
                              <span className="ml-1.5 rounded bg-warning/15 px-1 py-0.5 font-sans text-[10px] text-warning">
                                估算
                              </span>
                            ) : null}
                          </td>
                          <td className="px-2 py-1 text-muted-foreground">{entry.currency}</td>
                          <td className="num px-2 py-1 text-right text-foreground">{entry.input}</td>
                          <td className="num px-2 py-1 text-right text-foreground">{entry.output}</td>
                          <td className="num px-2 py-1 text-right text-muted-foreground">
                            {entry.cacheHit}
                          </td>
                          <td className="num px-2 py-1 text-right text-muted-foreground">
                            {entry.cacheWrite ?? "—"}
                          </td>
                          <td className="py-1 pl-2 pr-4 text-right">
                            <Button
                              size="sm"
                              disabled={locked}
                              onClick={() => overrideCatalogEntry(entry)}
                            >
                              覆盖
                            </Button>
                          </td>
                        </tr>
                      ))}
                      {filteredCatalog.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="py-6 text-center text-muted-foreground">
                            没有匹配「{catalogSearch.trim()}」的定价规则
                          </td>
                        </tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
              </SettingsCard>
            </>
          ) : null}

          {/* Section 3: Tools, WSL & Workspaces */}
          {section === "tools" ? (
            <>
              <SettingsSectionHeader
                title="工具与数据源"
                description="控制各设备视图中显示哪些 AI 编程工具、WSL 子系统扫描与工作区别名。"
                actions={
                  deviceList.length > 1 ? (
                    <SegmentedTabs
                      ariaLabel="设置工具可见性的设备"
                      value={activeVisibilityDevice}
                      onChange={setVisibilityDevice}
                      options={deviceList.map(({ id, label }) => ({
                        value: id,
                        label: <span className="max-w-[120px] truncate">{label}</span>,
                      }))}
                    />
                  ) : null
                }
              />

              <SettingsCard
                title="已接入工具"
                description="关闭后仅在图表和筛选项中隐藏对应工具，不会删除任何本地账本数据。"
              >
                <ul className="divide-y divide-border/50">
                  {(settings?.sources ?? []).map((src) => {
                    const hidden = isToolHiddenForDevice(hiddenTools, src.id, activeVisibilityDevice);
                    const installed = src.installed ?? src.roots.length > 0;
                    const isLocalDevice = activeVisibilityDevice === "local";
                    return (
                      <li key={src.id} className="flex items-center justify-between gap-4 py-2.5">
                        <div className="flex min-w-0 items-center gap-3">
                          <ProviderMark tool={src.id} label={src.label} size={18} />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-[13px] font-medium text-foreground">{src.label}</span>
                              {isLocalDevice ? (
                                <span
                                  className={`inline-flex items-center gap-1 text-[11px] ${
                                    installed ? "text-success" : "text-muted-foreground"
                                  }`}
                                >
                                  <span
                                    aria-hidden="true"
                                    className={`h-1.5 w-1.5 rounded-full ${
                                      installed ? "bg-success" : "bg-muted-foreground/45"
                                    }`}
                                  />
                                  {installed ? "已检测到" : "未找到"}
                                </span>
                              ) : null}
                            </div>
                            <p
                              className="truncate font-mono text-[11px] text-muted-foreground"
                              title={isLocalDevice ? src.roots.join(" ; ") : undefined}
                            >
                              {isLocalDevice
                                ? src.roots.length > 0
                                  ? src.roots.join(" · ")
                                  : "未发现默认日志目录"
                                : "控制该工具在所选设备视图中的可见性"}
                            </p>
                          </div>
                        </div>
                        <Switch
                          checked={!hidden}
                          disabled={locked}
                          onCheckedChange={(on) => void toggleHiddenTool(src.id, on)}
                          aria-label={`${src.label} 在界面中显示`}
                        />
                      </li>
                    );
                  })}
                </ul>
              </SettingsCard>

              <SettingsCard
                title="WSL 子系统直扫"
                description="无需在 WSL 内安装服务，直接从 Windows 读取 \\wsl.localhost 下的日志（仅统计基础用量）。已在「多设备与远程」接入的 WSL 节点会自动以远端为准，不会重复统计。"
                actions={
                  <Button variant="surface" disabled={wslProbing} onClick={() => void probeWsl()}>
                    <IconRefresh size={13} className={wslProbing ? "icon-spin text-primary" : ""} />
                    <span>{wslProbing ? "探测中…" : "探测发行版"}</span>
                  </Button>
                }
              >
                <div className="divide-y divide-border/50">
                  {wslInfo?.distros.some((d) => Boolean(d.coveredByPeer || d.coveredByPeerLabel)) ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 py-3 text-xs">
                      <span className="min-w-0 text-foreground/85">
                        <strong className="font-medium text-foreground">
                          {wslInfo.distros
                            .filter((d) => Boolean(d.coveredByPeer || d.coveredByPeerLabel))
                            .map((d) =>
                              d.coveredByPeerLabel ? `${d.name}（→ ${d.coveredByPeerLabel}）` : d.name,
                            )
                            .join("、")}
                        </strong>{" "}
                        已通过「多设备与远程」连接并接管用量、额度、会话与扩展，无需开启直扫。
                      </span>
                      <Button size="sm" variant="surface" onClick={() => setSection("sync")}>
                        管理远端节点
                      </Button>
                    </div>
                  ) : null}

                  {wslError ? (
                    <p role="alert" className="py-3 text-xs text-destructive">
                      {wslError}
                    </p>
                  ) : null}

                  {wslInfo && !wslInfo.supported ? (
                    <p className="py-3 text-xs text-muted-foreground">
                      当前系统不是 Windows，WSL 跨子系统扫描仅在 Windows 主机上可用。
                    </p>
                  ) : (
                    <>
                      <SettingRow
                        title="启用 WSL 日志采集"
                        description="自动发现并增量扫描 WSL2 发行版内的本地日志目录。"
                        control={
                          <Switch
                            checked={includeWsl}
                            disabled={wslSaving || locked}
                            onCheckedChange={(on) => void handleApplyWsl(on, selectedDistros)}
                            aria-label="启用 WSL 日志采集"
                          />
                        }
                      />
                      {includeWsl ? (
                        <SettingRow
                          title="跳过已同步的发行版"
                          description="若发行版已配置多设备同步，则自动跳过本地直扫，避免重复统计。"
                          control={
                            <Switch
                              checked={skipSyncedDistros}
                              disabled={wslSaving || locked}
                              onCheckedChange={(on) =>
                                void handleApplyWsl(
                                  includeWsl,
                                  selectedDistros,
                                  on,
                                  on ? "已开启跳过已同步的 WSL 发行版" : "已关闭跳过已同步的 WSL 发行版",
                                )
                              }
                              aria-label="跳过已同步的发行版"
                            />
                          }
                        />
                      ) : null}
                      {includeWsl && wslInfo ? (
                        <div className="py-3">
                          <div className="text-[13px] font-medium text-foreground">扫描范围</div>
                          <p className="mt-0.5 text-[12px] leading-[18px] text-muted-foreground">
                            选择要扫描的发行版；全部不选表示扫描所有发行版。
                          </p>
                          {wslInfo.distros.length > 0 ? (
                            <div className="mt-2.5 flex flex-wrap gap-2">
                              {wslInfo.distros.map((d) => {
                                const active = selectedDistros.includes(d.name);
                                const covered = Boolean(d.coveredByPeer || d.coveredByPeerLabel);
                                return (
                                  <Button
                                    variant="surface"
                                    key={d.name}
                                    disabled={wslSaving || locked}
                                    onClick={() => {
                                      const next = active
                                        ? selectedDistros.filter((n) => n !== d.name)
                                        : [...selectedDistros, d.name];
                                      void handleApplyWsl(
                                        includeWsl,
                                        next,
                                        skipSyncedDistros,
                                        next.length > 0
                                          ? `已更新 WSL 发行版白名单（${next.join(", ")}）`
                                          : "已恢复扫描全部 WSL 发行版",
                                      );
                                    }}
                                    active={active}
                                    aria-pressed={active}
                                    title={
                                      covered
                                        ? `已由远端「${d.coveredByPeerLabel || "WSL 节点"}」接管，本地直扫自动跳过`
                                        : undefined
                                    }
                                    className="max-w-full"
                                  >
                                    <span
                                      aria-hidden="true"
                                      className={`h-1.5 w-1.5 rounded-full ${
                                        d.reachable ? "bg-success" : "bg-muted-foreground/45"
                                      }`}
                                    />
                                    <span className="truncate">{d.name}</span>
                                    {covered ? (
                                      <span className="text-[10.5px] text-muted-foreground">· 远端接管</span>
                                    ) : null}
                                  </Button>
                                );
                              })}
                            </div>
                          ) : (
                            <p className="mt-2 text-xs text-muted-foreground">
                              未探测到可访问的发行版。确认 WSL2 已启动后点击「探测发行版」。
                            </p>
                          )}
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              </SettingsCard>

              <SettingsCard
                title={
                  <>
                    工作区显示别名
                    <span className="num ml-1.5 font-normal text-muted-foreground">
                      {Object.keys(workspaceAliases).length}
                    </span>
                  </>
                }
                description="为长路径或难记的项目目录指定简短名称，仅保存在本机。"
              >
                <div className="grid gap-2 py-3 sm:grid-cols-[1.4fr_1fr_auto]">
                  <Input
                    inputSize="lg"
                    mono
                    type="text"
                    disabled={locked}
                    aria-label="工作区原始 key / 路径"
                    spellCheck={false}
                    autoComplete="off"
                    value={newWsKey}
                    onChange={(e) => setNewWsKey(e.target.value)}
                    placeholder="工作区原始 key / 路径…"
                  />
                  <Input
                    inputSize="lg"
                    type="text"
                    disabled={locked}
                    aria-label="工作区显示别名"
                    spellCheck={false}
                    autoComplete="off"
                    value={newWsAlias}
                    onChange={(e) => setNewWsAlias(e.target.value)}
                    placeholder="显示别名，如 TokenPulse…"
                  />
                  <Button
                    variant="primary"
                    size="lg"
                    disabled={locked || !newWsKey.trim() || !newWsAlias.trim()}
                    onClick={() => void addWorkspaceAlias()}
                  >
                    <IconPlus size={13} />
                    <span>添加别名</span>
                  </Button>
                </div>
                {Object.keys(workspaceAliases).length > 0 ? (
                  <ul className="divide-y divide-border/50 border-t border-border/50">
                    {Object.entries(workspaceAliases).map(([key, alias]) => (
                      <AliasRow
                        key={key}
                        primary={alias}
                        secondary={key}
                        removeLabel={`移除工作区别名 ${key}`}
                        onRemove={settings?.readOnly ? undefined : () => void removeWorkspaceAlias(key)}
                      />
                    ))}
                  </ul>
                ) : null}
              </SettingsCard>
            </>
          ) : null}

          {/* Section 4: Remote Devices & Sync */}
          {section === "sync" ? (
            <>
              <SettingsSectionHeader
                title="多设备与远程"
                description="直连远程设备查看实时额度与只读会话，或通过 Local / WebDAV / SSH 定时同步汇总数据。"
              />

              <SyncSettingsPanel
                readOnly={locked}
                onChanged={onPricingSaved}
                onOutdatedCountChange={setOutdatedRemoteCount}
              />

              {/* Quiet inline security boundary strip */}
              <div
                aria-label="本机安全边界"
                className="flex flex-wrap items-center justify-between gap-2 px-1 pt-0.5 text-[11px] text-muted-foreground"
              >
                <span className="inline-flex items-center gap-1.5">
                  <IconShieldCheck size={13} className="shrink-0 text-success" />
                  <span>仅 127.0.0.1 回环监听 · 写接口同源校验 · 密钥永不回显 · 会话脱敏不落库</span>
                </span>
              </div>
            </>
          ) : null}

          {/* Section 5: CC Switch Bridge */}
          {section === "integrations" ? (
            <>
              <SettingsSectionHeader
                title="CC Switch 桥接"
                description="把已连接远程设备（及可选本机）的用量逐笔、幂等地写入 CC Switch 本地数据库。"
              />
              <KimiAndBridgePanel readOnly={locked} />
            </>
          ) : null}

          {/* Section 6: About */}
          {section === "about" ? (
            <AboutPanel
              dataDir={settings?.dataDir}
              deviceCount={deviceList.length}
              readOnly={locked}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

const SECURITY_ITEMS = [
  {
    title: "仅本机回环监听",
    desc: "主服务只绑定 127.0.0.1，拒绝任何非本机 Host 的请求（HTTP 421）。",
  },
  {
    title: "写接口同源校验",
    desc: "所有 POST / PUT / DELETE 请求都会校验 Origin，防止跨站伪造。",
  },
  {
    title: "会话正文不落库、密钥自动脱敏",
    desc: "SQLite 不保存对话正文；预览时自动抹除 PEM 私钥、API Key 与 Bearer Token。",
  },
  {
    title: "接口不回显明文秘密",
    desc: "密钥与同步口令只保存在本机，读取接口仅返回是否已配置。",
  },
] as const;

function AliasRow({
  primary,
  secondary,
  removeLabel,
  onRemove,
}: {
  primary: string;
  secondary: string;
  removeLabel: string;
  onRemove?: () => void;
}) {
  return (
    <li className="flex items-center justify-between gap-3 py-2 text-xs">
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 font-medium text-foreground">{primary}</span>
        <span className="truncate font-mono text-[11px] text-muted-foreground" title={secondary} translate="no">
          {secondary}
        </span>
      </div>
      {onRemove ? (
        <button
          type="button"
          aria-label={removeLabel}
          title="移除"
          onClick={onRemove}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
        >
          <IconTrash size={13} />
        </button>
      ) : null}
    </li>
  );
}
