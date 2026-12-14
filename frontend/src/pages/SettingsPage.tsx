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
import type { LayoutPreference } from "../lib/desktop";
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
  IconTrash,
} from "../components/Icons";
import type { SettingsSection } from "../lib/routing";
import { SyncSettingsPanel } from "../components/SyncSettingsPanel";
import { KimiAndBridgePanel } from "../components/KimiAndBridgePanel";
import { AboutPanel } from "../components/AboutPanel";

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
  const [wslInfo, setWslInfo] = useState<WslDistrosResponse | null>(null);
  const [wslProbing, setWslProbing] = useState(false);
  const [wslError, setWslError] = useState<string | null>(null);
  const wslAttemptedRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [fxRateInput, setFxRateInput] = useState("6.67");
  const [scanIntervalInput, setScanIntervalInput] = useState("300");
  const [dataDirCopied, setDataDirCopied] = useState(false);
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
  const [modelsDevQuery, setModelsDevQuery] = useState("");
  const [modelsDevPrices, setModelsDevPrices] = useState<ModelsDevPriceItem[]>([]);
  const [saving, setSaving] = useState(false);
  const [wslSaving, setWslSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(
    null,
  );

  const [outdatedRemoteCount, setOutdatedRemoteCount] = useState(0);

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
  }, []);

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
  }, [section, modelsDevQuery]);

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
    if (!k || !v || settings?.readOnly) return;
    setModelAliases((prev) => ({ ...prev, [k]: v }));
    setNewAliasKey("");
    setNewAliasTarget("");
    setSaveFeedback({
      kind: "ok",
      text: `已添加模型显示别名草稿（${k} → ${v}），点击「保存定价」后生效`,
    });
  };

  const removeModelAliasDraft = (key: string) => {
    if (settings?.readOnly) return;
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
    if (settings?.readOnly) return;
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
    if (settings?.readOnly) return;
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
    if (!key || !alias || settings?.readOnly) return;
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
    if (settings?.readOnly) return;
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

  const handleSaveGeneral = async () => {
    const scanSec = Math.round(Number(scanIntervalInput));
    if (!Number.isFinite(scanSec) || scanSec < 15 || scanSec > 3600) {
      setSaveFeedback({ kind: "err", text: "兜底全量巡检间隔需在 15 ~ 3600 秒之间" });
      return;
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
    const fx = Number(fxRateInput);
    if (!Number.isFinite(fx) || fx <= 0 || fx > 1000) {
      setSaveFeedback({ kind: "err", text: "汇率必须为 0 ~ 1000 之间的有效数字" });
      return;
    }
    const cleaned: CustomPrice[] = [];
    const seenModels = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const model = row.model.trim();
      const hasRateInput =
        row.input.trim() ||
        row.output.trim() ||
        row.cacheHit.trim() ||
        row.cacheWrite.trim() ||
        row.cacheWriteLong.trim();
      if (!model) {
        if (hasRateInput) {
          setSaveFeedback({ kind: "err", text: `第 ${i + 1} 行已填写单价，请补充模型名 / 规则 ID` });
          return;
        }
        continue;
      }
      if (seenModels.has(model)) {
        setSaveFeedback({ kind: "err", text: `自定义价格中存在重复的模型 ID：${model}` });
        return;
      }
      seenModels.add(model);
      const input = parseOptionalRate(row.input);
      const output = parseOptionalRate(row.output);
      const cacheHit = parseOptionalRate(row.cacheHit);
      const cacheWrite = parseOptionalRate(row.cacheWrite);
      const cacheWriteLong = parseOptionalRate(row.cacheWriteLong);
      if (!input.ok || !output.ok || !cacheHit.ok || !cacheWrite.ok || !cacheWriteLong.ok) {
        setSaveFeedback({
          kind: "err",
          text: `模型「${model}」包含非法单价，请输入大于等于 0 的数字或留空`,
        });
        return;
      }
      cleaned.push({
        model,
        currency: row.currency,
        input: input.value,
        output: output.value,
        cacheHit: cacheHit.value,
        cacheWrite: cacheWrite.value,
        cacheWriteLong: cacheWriteLong.value,
      });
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

  return (
    <div className="flex flex-col gap-4 pb-8">
      {/* Compact horizontal fallback pills only when primary desktop sidebar is collapsed or in Web topbar mode */}
      {!hideSideNav ? (
        <nav
          aria-label="设置分区"
          className="flex flex-wrap gap-1 rounded-lg border border-border bg-secondary/40 p-1.5"
        >
          {SECTION_NAV.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setSection(item.id);
                  setSaveFeedback(null);
                }}
                aria-current={active ? "page" : undefined}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  active
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:bg-secondary hover:text-foreground"
                }`}
              >
                <Icon size={13} className="shrink-0" />
                <span>{item.label}</span>
                {item.id === "sync" && outdatedRemoteCount > 0 ? (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                      active
                        ? "bg-primary-foreground/20 text-primary-foreground"
                        : "bg-warning/15 text-warning"
                    }`}
                  >
                    {outdatedRemoteCount} 待更新
                  </span>
                ) : null}
              </button>
            );
          })}
        </nav>
      ) : null}

      {/* Main Content Column */}
      <div className="min-w-0 w-full max-w-4xl space-y-5">
        {settings?.readOnly ? (
          <div className="rounded-lg border border-warning/40 bg-warning/10 px-4 py-2.5 text-xs text-warning">
            当前连接处于只读模式（旧版兼容账本或只读实例），所有写入与配置修改均已禁用。
          </div>
        ) : null}

        {error ? (
          <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
            {error}
          </div>
        ) : null}

        {saveFeedback ? (
          <div
            role={saveFeedback.kind === "ok" ? "status" : "alert"}
            className={`sticky top-14 z-20 flex items-center justify-between gap-2 rounded-lg px-4 py-2.5 text-xs shadow-sm backdrop-blur-sm [.shell-sidebar_&]:top-2 ${
              saveFeedback.kind === "ok"
                ? "border border-success/40 bg-success/15 text-success"
                : "border border-destructive/40 bg-destructive/15 text-destructive"
            }`}
          >
            <span>{saveFeedback.text}</span>
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => setSaveFeedback(null)}
              className="shrink-0 opacity-75 hover:opacity-100"
            >
              <IconClose size={12} />
            </button>
          </div>
        ) : null}

        {/* Section 1: General & Appearance */}
        {section === "general" ? (
          <div className="space-y-5">
            <div>
              <h1 className="text-lg font-semibold tracking-tight text-foreground">通用与外观</h1>
              <p className="mt-1 text-sm text-muted-foreground">
                配置客户端布局形态、后台巡检频率与本地数据目录，所有设置即时生效
              </p>
            </div>

            <section className="divide-y divide-border/60 rounded-lg border border-border bg-card shadow-card">
              {onLayoutPreferenceChange ? (
                <div className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="space-y-1">
                    <div className="text-sm font-medium text-foreground">界面布局模式</div>
                    <p className="text-xs text-muted-foreground">
                      桌面客户端默认使用左侧分组侧边栏与自定义标题栏，浏览器默认使用顶栏导航
                    </p>
                  </div>
                  <div className="inline-flex shrink-0 rounded-lg border border-border bg-secondary/50 p-0.5 text-xs">
                    {(
                      [
                        ["auto", "自动适配"],
                        ["sidebar", "桌面侧边栏"],
                        ["topbar", "Web 顶栏"],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        onClick={() => onLayoutPreferenceChange(val)}
                        className={`rounded-md px-3 py-1.5 font-medium transition-colors ${
                          layoutPreference === val
                            ? "bg-background text-foreground shadow-sm"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              <div className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
                <div className="space-y-1">
                  <label className="text-sm font-medium text-foreground" htmlFor="dm-scan-interval">
                    兜底全量巡检间隔（秒）
                  </label>
                  <p className="text-xs text-muted-foreground">
                    日常依赖文件系统监听实时增量采集；此间隔仅作周期性兜底校验（15 ~ 3600 秒）
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <input
                    id="dm-scan-interval"
                    type="number"
                    step="15"
                    min="15"
                    max="3600"
                    value={scanIntervalInput}
                    disabled={Boolean(settings?.readOnly)}
                    onChange={(e) => setScanIntervalInput(e.target.value)}
                    className="h-9 w-24 rounded-md border border-border bg-background px-3 text-xs text-foreground outline-none focus:border-primary num"
                  />
                  <button
                    type="button"
                    disabled={saving || Boolean(settings?.readOnly)}
                    onClick={() => void handleSaveGeneral()}
                    className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
                  >
                    <IconCheck size={13} />
                    <span>{saving ? "保存中..." : "保存"}</span>
                  </button>
                </div>
              </div>

              <div className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 space-y-1">
                  <div className="text-sm font-medium text-foreground">本地数据目录</div>
                  <p className="break-all font-mono text-xs text-muted-foreground">
                    {settings?.dataDir || "—"}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {settings?.dataDir ? (
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard
                          ?.writeText(settings.dataDir)
                          .then(() => {
                            setDataDirCopied(true);
                            window.setTimeout(() => setDataDirCopied(false), 1800);
                          })
                          .catch(() => {});
                      }}
                      className="h-8 rounded-md border border-border bg-card px-2.5 text-xs text-foreground hover:bg-secondary"
                    >
                      {dataDirCopied ? "已复制路径" : "复制路径"}
                    </button>
                  ) : null}
                  <span className="rounded-md bg-secondary px-2.5 py-1 text-[11px] text-muted-foreground">
                    SQLite 账本与本地配置
                  </span>
                </div>
              </div>
            </section>
          </div>
        ) : null}

        {/* Section 2: Pricing (dedicated roomy view matching legacy PricesPage) */}
        {section === "prices" ? (
          <div className="space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h1 className="text-lg font-semibold tracking-tight text-foreground">模型定价与汇率</h1>
                <p className="mt-1 text-sm text-muted-foreground">
                  费用在查询时实时按账本重算，修改汇率或自定义单价后立即生效（单位：每百万 Token）
                </p>
              </div>
              <button
                type="button"
                disabled={saving || Boolean(settings?.readOnly)}
                onClick={() => void handleSavePricing()}
                className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-4 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
              >
                <IconCheck size={14} />
                <span>{saving ? "保存中..." : "保存定价"}</span>
              </button>
            </div>

            <section className="rounded-lg border border-border bg-card p-5 shadow-card space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 pb-4">
                <div>
                  <label className="text-sm font-medium text-foreground" htmlFor="dm-fx-rate">
                    参考汇率（1 USD = CNY）
                  </label>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    用于将美元计价模型的费用换算为人民币展示
                  </p>
                </div>
                <input
                  id="dm-fx-rate"
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={fxRateInput}
                  disabled={Boolean(settings?.readOnly)}
                  onChange={(e) => setFxRateInput(e.target.value)}
                  className="h-9 w-28 rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-primary num"
                />
              </div>

              <div>
                <div className="mb-3 flex items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-medium text-foreground">
                      自定义价格覆盖（{rows.length} 条）
                    </h2>
                    <p className="text-xs text-muted-foreground">
                      高于内置价目表优先级，支持精确模型 ID 或规则前缀
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={Boolean(settings?.readOnly)}
                    onClick={addEmptyRow}
                    className="inline-flex h-8 items-center gap-1 rounded-md border border-border bg-card px-3 text-xs text-foreground hover:bg-secondary disabled:opacity-45"
                  >
                    <IconPlus size={13} />
                    <span>新增一行</span>
                  </button>
                </div>

                {rows.length === 0 ? (
                  <div className="rounded-md border border-dashed border-border py-8 text-center text-xs text-muted-foreground">
                    当前全部使用内置参考价目表；可点击右上角「新增一行」或从下方一键覆盖 / 导入。
                  </div>
                ) : (
                  <div className="overflow-x-auto rounded-md border border-border/70">
                    <table className="w-full border-collapse text-xs">
                      <thead className="bg-secondary/50">
                        <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                          <th className="py-2 pl-3 pr-2 font-medium">模型名 / 规则 ID</th>
                          <th className="w-20 py-2 px-1.5 font-medium">币种</th>
                          <th className="w-20 py-2 px-1.5 font-medium">输入 /M</th>
                          <th className="w-20 py-2 px-1.5 font-medium">输出 /M</th>
                          <th className="w-20 py-2 px-1.5 font-medium">缓存读 /M</th>
                          <th className="w-20 py-2 px-1.5 font-medium">缓存写 /M</th>
                          <th className="w-20 py-2 px-1.5 font-medium">长缓存 /M</th>
                          <th className="w-10 py-2 pl-1.5 pr-2 text-right font-medium" />
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/50">
                        {rows.map((row, idx) => (
                          <tr key={row.rowId}>
                            <td className="py-1.5 pl-3 pr-2">
                              <input
                                type="text"
                                disabled={Boolean(settings?.readOnly)}
                                value={row.model}
                                placeholder="如 claude-sonnet-4-5"
                                onChange={(e) => updateRow(idx, { model: e.target.value })}
                                className="h-8 w-full rounded border border-border bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-primary disabled:opacity-50"
                              />
                            </td>
                            <td className="py-1.5 px-1.5">
                              <SingleSelect
                                ariaLabel="币种"
                                disabled={Boolean(settings?.readOnly)}
                                value={row.currency}
                                onChange={(next) =>
                                  updateRow(idx, {
                                    currency: next === "CNY" ? "CNY" : "USD",
                                  })
                                }
                                className="h-8 w-full min-w-[72px] bg-background hover:bg-secondary/40"
                                menuClassName="w-full min-w-[80px]"
                                options={[
                                  { value: "USD", label: "USD" },
                                  { value: "CNY", label: "CNY" },
                                ]}
                              />
                            </td>
                            {(
                              ["input", "output", "cacheHit", "cacheWrite", "cacheWriteLong"] as const
                            ).map((field) => (
                              <td key={field} className="py-1.5 px-1.5">
                                <input
                                  type="number"
                                  step="0.01"
                                  min="0"
                                  disabled={Boolean(settings?.readOnly)}
                                  value={row[field]}
                                  placeholder="—"
                                  onChange={(e) => updateRow(idx, { [field]: e.target.value })}
                                  className="h-8 w-full rounded border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-primary disabled:opacity-50 num"
                                />
                              </td>
                            ))}
                            <td className="py-1.5 pl-1.5 pr-2 text-right">
                              <button
                                type="button"
                                aria-label="删除此行"
                                disabled={Boolean(settings?.readOnly)}
                                onClick={() => removeRow(idx)}
                                className="rounded p-1.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive disabled:opacity-40"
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
              </div>
            </section>

            {/* Model Display Aliases */}
            <section className="space-y-4 rounded-lg border border-border bg-card p-5 shadow-card">
              <div>
                <h2 className="text-sm font-medium text-foreground">
                  模型显示别名（{Object.keys(modelAliases).length} 条）
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  将冗长或内部模型 ID 映射为更易读的展示名称；编辑后点击上方「保存定价」统一落盘
                </p>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-[1.3fr_1fr_auto]">
                <input
                  type="text"
                  aria-label="原始模型 ID"
                  disabled={Boolean(settings?.readOnly)}
                  value={newAliasKey}
                  onChange={(e) => setNewAliasKey(e.target.value)}
                  placeholder="原始模型 ID（如 claude-sonnet-4-5-20250929）"
                  className="h-9 rounded-md border border-border bg-background px-3 font-mono text-xs text-foreground outline-none focus:border-primary disabled:opacity-50"
                />
                <input
                  type="text"
                  aria-label="模型显示名称"
                  disabled={Boolean(settings?.readOnly)}
                  value={newAliasTarget}
                  onChange={(e) => setNewAliasTarget(e.target.value)}
                  placeholder="显示名称（如 Sonnet 4.5）"
                  className="h-9 rounded-md border border-border bg-background px-3 text-xs text-foreground outline-none focus:border-primary disabled:opacity-50"
                />
                <button
                  type="button"
                  disabled={Boolean(settings?.readOnly) || !newAliasKey.trim() || !newAliasTarget.trim()}
                  onClick={addModelAliasDraft}
                  className="h-9 rounded-md border border-border bg-card px-3.5 text-xs text-foreground hover:bg-secondary disabled:opacity-45"
                >
                  添加别名
                </button>
              </div>
              {Object.keys(modelAliases).length > 0 ? (
                <ul className="divide-y divide-border/50 rounded-md border border-border/70">
                  {Object.entries(modelAliases).map(([modelKey, display]) => (
                    <li
                      key={modelKey}
                      className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <span className="font-medium text-foreground">{display}</span>
                        <span className="ml-2 font-mono text-[11px] text-muted-foreground">
                          {modelKey}
                        </span>
                      </div>
                      {!settings?.readOnly ? (
                        <button
                          type="button"
                          aria-label={`移除模型别名 ${modelKey}`}
                          onClick={() => removeModelAliasDraft(modelKey)}
                          className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                        >
                          <IconTrash size={13} />
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>

            {/* models.dev Price Catalog */}
            <section className="rounded-lg border border-border bg-card p-5 shadow-card">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-medium text-foreground">models.dev 价格目录检索</h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    从本地缓存的 models.dev 目录检索美元参考价，一键导入自定义价格表
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <div className="relative">
                    <IconSearch
                      size={13}
                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                    />
                    <input
                      type="text"
                      value={modelsDevQuery}
                      onChange={(e) => setModelsDevQuery(e.target.value)}
                      placeholder="搜索模型或提供商..."
                      className="h-8 w-56 rounded-md border border-border bg-background pl-8 pr-2.5 text-xs text-foreground outline-none focus:border-primary"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={Boolean(settings?.readOnly)}
                    onClick={async () => {
                      try {
                        await fetchJson("/api/kimi-config/catalog/refresh", { method: "POST" });
                        const sp = new URLSearchParams({ limit: "30" });
                        if (modelsDevQuery.trim()) sp.set("q", modelsDevQuery.trim());
                        const res = await fetchJson<{ items?: ModelsDevPriceItem[] }>(
                          `/api/kimi-config/catalog/prices?${sp.toString()}`,
                        );
                        setModelsDevPrices(res.items ?? []);
                        setSaveFeedback({ kind: "ok", text: "已刷新 models.dev 模型价格目录" });
                      } catch (err: unknown) {
                        setSaveFeedback({
                          kind: "err",
                          text: `刷新目录失败：${err instanceof Error ? err.message : "网络不可达"}`,
                        });
                      }
                    }}
                    className="h-8 shrink-0 rounded-md border border-border bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-45"
                  >
                    刷新目录
                  </button>
                </div>
              </div>
              {modelsDevPrices.length === 0 ? (
                <div className="py-4 text-center text-xs text-muted-foreground">
                  暂无匹配条目，可点击右上角「刷新目录」同步最新 models.dev 价目
                </div>
              ) : (
                <div className="max-h-56 overflow-auto rounded-md border border-border/70">
                  <table className="w-full border-collapse text-xs">
                    <thead className="sticky top-0 bg-secondary/90">
                      <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                        <th className="py-2 pl-3 pr-2 font-medium">模型 ID</th>
                        <th className="py-2 px-2 font-medium">提供商</th>
                        <th className="py-2 px-2 text-right font-medium">输入 ($/M)</th>
                        <th className="py-2 px-2 text-right font-medium">输出 ($/M)</th>
                        <th className="py-2 pl-2 pr-3 text-right font-medium">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/50">
                      {modelsDevPrices.map((item) => (
                        <tr key={`${item.provider}:${item.id}`} className="hover:bg-secondary/35">
                          <td className="py-2 pl-3 pr-2 font-mono text-foreground">{item.id}</td>
                          <td className="py-2 px-2 text-muted-foreground">{item.providerName}</td>
                          <td className="py-2 px-2 text-right num text-foreground">
                            {item.inputUsd ?? "—"}
                          </td>
                          <td className="py-2 px-2 text-right num text-foreground">
                            {item.outputUsd ?? "—"}
                          </td>
                          <td className="py-2 pl-2 pr-3 text-right">
                            <button
                              type="button"
                              disabled={Boolean(settings?.readOnly)}
                              onClick={() => importModelsDevPrice(item)}
                              className="rounded border border-border bg-card px-2 py-0.5 text-[11px] text-foreground hover:bg-secondary disabled:opacity-40"
                            >
                              导入
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Built-in Reference Catalog */}
            <section className="rounded-lg border border-border bg-card p-5 shadow-card">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-medium text-foreground">内置参考价目表</h2>
                  <p className="mt-0.5 text-xs text-muted-foreground num">
                    共 {settings?.catalog.length ?? 0} 条内置定价规则
                  </p>
                </div>
                <div className="relative">
                  <IconSearch
                    size={13}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                  />
                  <input
                    type="text"
                    value={catalogSearch}
                    onChange={(e) => setCatalogSearch(e.target.value)}
                    placeholder="筛选模型 ID..."
                    className="h-8 w-52 rounded-md border border-border bg-background pl-8 pr-2.5 text-xs text-foreground outline-none focus:border-primary"
                  />
                </div>
              </div>
              <div className="max-h-72 overflow-auto rounded-md border border-border/70">
                <table className="w-full border-collapse text-xs">
                  <thead className="sticky top-0 bg-secondary/90">
                    <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                      <th className="py-2 pl-3 pr-2 font-medium">定价规则 ID</th>
                      <th className="py-2 px-2 font-medium">币种</th>
                      <th className="py-2 px-2 text-right font-medium">输入 /M</th>
                      <th className="py-2 px-2 text-right font-medium">输出 /M</th>
                      <th className="py-2 px-2 text-right font-medium">缓存读 /M</th>
                      <th className="py-2 px-2 text-right font-medium">缓存写 /M</th>
                      <th className="py-2 pl-2 pr-3 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50">
                    {filteredCatalog.map((entry) => (
                      <tr key={entry.id} className="hover:bg-secondary/35">
                        <td className="py-2 pl-3 pr-2 font-mono text-foreground">
                          <span>{entry.id}</span>
                          {entry.estimated ? (
                            <span className="ml-1.5 rounded bg-warning/15 px-1 py-0.5 font-sans text-[10px] text-warning">
                              估算
                            </span>
                          ) : null}
                        </td>
                        <td className="py-2 px-2 text-muted-foreground">{entry.currency}</td>
                        <td className="py-2 px-2 text-right text-foreground num">{entry.input}</td>
                        <td className="py-2 px-2 text-right text-foreground num">{entry.output}</td>
                        <td className="py-2 px-2 text-right text-muted-foreground num">
                          {entry.cacheHit}
                        </td>
                        <td className="py-2 px-2 text-right text-muted-foreground num">
                          {entry.cacheWrite ?? "—"}
                        </td>
                        <td className="py-2 pl-2 pr-3 text-right">
                          <button
                            type="button"
                            disabled={Boolean(settings?.readOnly)}
                            onClick={() => overrideCatalogEntry(entry)}
                            className="rounded border border-border bg-card px-2 py-0.5 text-[11px] text-foreground hover:bg-secondary disabled:opacity-40"
                          >
                            覆盖
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        ) : null}

        {/* Section 3: Tools, WSL & Workspaces (matches legacy ToolsSettingsPage) */}
        {section === "tools" ? (
          <div className="space-y-5">
            <div>
              <h1 className="text-lg font-semibold tracking-tight text-foreground">工具与数据源</h1>
              <p className="mt-1 text-sm text-muted-foreground">
                管理各设备上显示的 AI 编程工具、WSL 子系统扫描以及工作区友好别名
              </p>
            </div>

            {/* Device tabs */}
            {deviceList.length > 1 ? (
              <div className="inline-flex flex-wrap gap-1 rounded-lg border border-border bg-secondary/45 p-1 text-xs">
                {deviceList.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => setVisibilityDevice(d.id)}
                    className={`rounded-md px-3 py-1 font-medium transition-colors ${
                      activeVisibilityDevice === d.id
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {d.label}
                  </button>
                ))}
              </div>
            ) : null}

            {/* Tool visibility card with Switches (legacy ToolsSettingsPage layout) */}
            <section className="overflow-hidden rounded-lg border border-border bg-card shadow-card">
              <div className="border-b border-border/60 px-5 py-4">
                <h2 className="text-base font-semibold text-foreground">已接入工具列表</h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  关闭开关仅在图表和筛选项中隐藏对应工具，不会删除任何本地账本数据
                </p>
              </div>
              <ul className="divide-y divide-border/50">
                {(settings?.sources ?? []).map((src) => {
                  const hidden = isToolHiddenForDevice(hiddenTools, src.id, activeVisibilityDevice);
                  const visible = !hidden;
                  const installed = src.installed ?? src.roots.length > 0;
                  const isLocalDevice = activeVisibilityDevice === "local";
                  return (
                    <li
                      key={src.id}
                      className="flex flex-col gap-2 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2">
                          <ProviderMark tool={src.id} label={src.label} size={16} />
                          <span className="text-sm font-semibold text-foreground">{src.label}</span>
                          {isLocalDevice ? (
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                installed
                                  ? "bg-success/15 text-success"
                                  : "bg-secondary text-muted-foreground"
                              }`}
                            >
                              {installed ? "已检测到" : "未找到"}
                            </span>
                          ) : null}
                        </div>
                        {isLocalDevice ? (
                          <p
                            className="truncate font-mono text-[11px] text-muted-foreground"
                            title={src.roots.join(" ; ")}
                          >
                            {src.roots.length > 0 ? src.roots.join(" · ") : "未发现默认日志目录"}
                          </p>
                        ) : (
                          <p className="text-[11px] text-muted-foreground">
                            控制该工具在所选设备视图中的可见性
                          </p>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2.5">
                        <span className="text-xs text-muted-foreground">在界面中显示</span>
                        <Switch
                          checked={visible}
                          disabled={Boolean(settings?.readOnly)}
                          onCheckedChange={(on) => void toggleHiddenTool(src.id, on)}
                          aria-label={`${src.label} 在界面中显示`}
                        />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>

            {/* WSL Scanning Card */}
            <section className="rounded-lg border border-border bg-card p-5 shadow-card space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-foreground">
                    WSL 跨子系统直扫（轻量备选）
                  </h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    无需在 WSL 内安装服务，直接从 Windows 读取 \\wsl.localhost 日志（仅统计基础用量）。若已在「多设备与远程」接入该 WSL 节点，系统会自动以远端节点为准并跳过本地直扫，不会重复统计或出现重复设备。
                  </p>
                </div>
                <button
                  type="button"
                  disabled={wslProbing}
                  onClick={() => void probeWsl()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-card px-3 text-xs text-foreground hover:bg-secondary disabled:opacity-45"
                >
                  <IconRefresh size={13} className={wslProbing ? "icon-spin text-primary" : ""} />
                  <span>探测发行版</span>
                </button>
              </div>

              {wslInfo?.distros.some((d) => Boolean(d.coveredByPeer || d.coveredByPeerLabel)) ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/25 bg-primary/[0.06] px-3.5 py-2.5 text-xs">
                  <span className="text-foreground">
                    检测到{" "}
                    <strong>
                      {wslInfo.distros
                        .filter((d) => Boolean(d.coveredByPeer || d.coveredByPeerLabel))
                        .map((d) =>
                          d.coveredByPeerLabel ? `${d.name}（→ ${d.coveredByPeerLabel}）` : d.name,
                        )
                        .join("、")}
                    </strong>{" "}
                    已通过「多设备与远程」连接，已自动接管用量、额度、会话与扩展，无需重复开启直扫。
                  </span>
                  <button
                    type="button"
                    onClick={() => setSection("sync")}
                    className="shrink-0 rounded-md border border-primary/30 bg-background px-2.5 py-1 text-[11px] font-medium text-primary hover:bg-primary/10"
                  >
                    管理远端节点
                  </button>
                </div>
              ) : null}

              {wslError ? (
                <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {wslError}
                </div>
              ) : null}

              {wslInfo && !wslInfo.supported ? (
                <div className="rounded-md border border-border/70 bg-secondary/35 px-3 py-2.5 text-xs text-muted-foreground">
                  当前操作系统不是 Windows，WSL 跨子系统扫描仅在 Windows 主机上可用。
                </div>
              ) : (
                <div className="space-y-3 border-t border-border/60 pt-4">
                  <div className="flex items-center justify-between gap-4">
                    <div className="space-y-0.5">
                      <div className="text-sm font-medium text-foreground">启用 WSL 日志采集</div>
                      <p className="text-xs text-muted-foreground">
                        自动发现并增量扫描 WSL2 发行版内的本地日志目录
                      </p>
                    </div>
                    <Switch
                      checked={includeWsl}
                      disabled={wslSaving || Boolean(settings?.readOnly)}
                      onCheckedChange={(on) => void handleApplyWsl(on, selectedDistros)}
                      aria-label="启用 WSL 日志采集"
                    />
                  </div>

                  {includeWsl ? (
                    <div className="flex items-center justify-between gap-4">
                      <div className="space-y-0.5">
                        <div className="text-sm font-medium text-foreground">
                          跳过已同步的对端发行版（防重复统计）
                        </div>
                        <p className="text-xs text-muted-foreground">
                          若该 WSL 发行版已配置多设备同步，则自动跳过本地直扫避免双计
                        </p>
                      </div>
                      <Switch
                        checked={skipSyncedDistros}
                        disabled={wslSaving || Boolean(settings?.readOnly)}
                        onCheckedChange={(on) =>
                          void handleApplyWsl(
                            includeWsl,
                            selectedDistros,
                            on,
                            on ? "已开启跳过已同步的 WSL 发行版" : "已关闭跳过已同步的 WSL 发行版",
                          )
                        }
                        aria-label="跳过已同步的对端发行版"
                      />
                    </div>
                  ) : null}

                  {includeWsl && wslInfo ? (
                    wslInfo.distros.length > 0 ? (
                      <div className="rounded-md border border-border/70 bg-secondary/25 p-3">
                        <div className="mb-2 text-xs font-medium text-foreground">
                          选择要扫描的发行版（留空表示扫描全部）：
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {wslInfo.distros.map((d) => {
                            const active = selectedDistros.includes(d.name);
                            return (
                              <button
                                key={d.name}
                                type="button"
                                disabled={wslSaving || Boolean(settings?.readOnly)}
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
                                className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors ${
                                  active
                                    ? "border-primary bg-primary/[0.12] font-medium text-foreground"
                                    : "border-border bg-card text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                <span
                                  className={`h-1.5 w-1.5 rounded-full ${
                                    d.reachable ? "bg-success" : "bg-muted-foreground/45"
                                  }`}
                                />
                                <span>{d.name}</span>
                                {d.coveredByPeer || d.coveredByPeerLabel ? (
                                  <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                    已由远端「{d.coveredByPeerLabel || "WSL 节点"}」接管 · 自动跳过
                                  </span>
                                ) : null}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ) : (
                      <div className="rounded-md border border-dashed border-border/70 px-3 py-2.5 text-xs text-muted-foreground">
                        未探测到可访问的 WSL 发行版，请确认 WSL2 已启动后点击右上角「探测发行版」。
                      </div>
                    )
                  ) : null}
                </div>
              )}
            </section>

            {/* Workspace Aliases Card */}
            <section className="rounded-lg border border-border bg-card p-5 shadow-card space-y-4">
              <div>
                <h2 className="text-base font-semibold text-foreground">工作区显示别名</h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  为长路径或难记的项目目录 key 指定简短友好的名称，仅保存在本机
                </p>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-[1.4fr_1fr_auto]">
                <input
                  type="text"
                  disabled={Boolean(settings?.readOnly)}
                  value={newWsKey}
                  onChange={(e) => setNewWsKey(e.target.value)}
                  placeholder="工作区原始 key / 路径"
                  className="h-9 rounded-md border border-border bg-background px-3 font-mono text-xs text-foreground outline-none focus:border-primary"
                />
                <input
                  type="text"
                  disabled={Boolean(settings?.readOnly)}
                  value={newWsAlias}
                  onChange={(e) => setNewWsAlias(e.target.value)}
                  placeholder="显示别名（如 TokenPulse）"
                  className="h-9 rounded-md border border-border bg-background px-3 text-xs text-foreground outline-none focus:border-primary"
                />
                <button
                  type="button"
                  disabled={Boolean(settings?.readOnly) || !newWsKey.trim() || !newWsAlias.trim()}
                  onClick={() => void addWorkspaceAlias()}
                  className="h-9 rounded-md bg-primary px-4 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
                >
                  添加别名
                </button>
              </div>
              {Object.keys(workspaceAliases).length > 0 ? (
                <ul className="divide-y divide-border/50 rounded-md border border-border/70">
                  {Object.entries(workspaceAliases).map(([key, alias]) => (
                    <li
                      key={key}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                    >
                      <div className="min-w-0">
                        <span className="font-medium text-foreground">{alias}</span>
                        <span className="ml-2 font-mono text-[11px] text-muted-foreground">
                          {key}
                        </span>
                      </div>
                      {!settings?.readOnly ? (
                        <button
                          type="button"
                          aria-label={`移除工作区别名 ${key}`}
                          title="移除别名"
                          onClick={() => void removeWorkspaceAlias(key)}
                          className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                        >
                          <IconTrash size={13} />
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          </div>
        ) : null}

        {/* Section 4: Remote Devices & Sync */}
        {section === "sync" ? (
          <div className="space-y-5">
            <div>
              <h1 className="text-lg font-semibold tracking-tight text-foreground">
                多设备与远程
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                管理远程直连设备（查看实时额度与只读会话），或配置 Local / WebDAV / SSH 定时汇总同步与隐私策略
              </p>
            </div>

            <SyncSettingsPanel
              readOnly={Boolean(settings?.readOnly)}
              onChanged={onPricingSaved}
              onOutdatedCountChange={setOutdatedRemoteCount}
            />

            <section className="rounded-lg border border-border bg-card p-5 shadow-card">
              <h2 className="text-base font-semibold text-foreground">本机安全边界</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                以下安全策略由 Rust 后端强制执行，保障本地日志与凭据安全
              </p>
              <div className="mt-4 grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
                {[
                  {
                    title: "纯回环监听（127.0.0.1）",
                    desc: "主服务仅绑定本机 IPv4 Loopback，拒绝任何非本机 Host 请求（HTTP 421）。",
                  },
                  {
                    title: "写接口 Origin 同源校验",
                    desc: "所有 POST / PUT / DELETE 写请求校验 Origin 头，防止跨站伪造。",
                  },
                  {
                    title: "会话正文零落库 + 密钥脱敏",
                    desc: "SQLite 不保存对话正文；按需预览时自动抹除 PEM 私钥、API Key 与 Bearer Token。",
                  },
                  {
                    title: "接口零明文秘密回显",
                    desc: "所有密钥与同步口令仅落盘本机，HTTP GET 仅返回 has* 状态布尔值。",
                  },
                ].map((item) => (
                  <div
                    key={item.title}
                    className="rounded-md border border-border/60 bg-secondary/30 p-3.5"
                  >
                    <div className="flex items-center gap-2 font-medium text-foreground">
                      <span className="h-2 w-2 rounded-full bg-success" />
                      <span>{item.title}</span>
                    </div>
                    <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                      {item.desc}
                    </p>
                  </div>
                ))}
              </div>
            </section>
          </div>
        ) : null}

        {/* Section 5: CC Switch Bridge */}
        {section === "integrations" ? (
          <div className="space-y-5">
            <div>
              <h1 className="text-lg font-semibold tracking-tight text-foreground">
                CC Switch 桥接
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                将已连接的远程设备（及可选本机）用量逐笔幂等桥接至 CC Switch 本地数据库
              </p>
            </div>
            <KimiAndBridgePanel readOnly={Boolean(settings?.readOnly)} />
          </div>
        ) : null}

        {/* Section 6: About */}
        {section === "about" ? (
          <AboutPanel
            dataDir={settings?.dataDir}
            deviceCount={deviceList.length}
            readOnly={Boolean(settings?.readOnly)}
          />
        ) : null}
      </div>
    </div>
  );
}
