import { useEffect, useMemo, useState } from "react";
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
import { ProviderMark } from "../components/ProviderMark";
import { SingleSelect } from "../components/FilterDropdown";
import { IconCheck, IconPlus, IconRefresh, IconSearch, IconTrash } from "../components/Icons";
import type { LayoutPreference } from "../lib/desktop";
import { SyncSettingsPanel } from "../components/SyncSettingsPanel";
import { KimiAndBridgePanel } from "../components/KimiAndBridgePanel";

interface SettingsPageProps {
  devices: DeviceOptionMeta[];
  initialSection?: "general" | "sync";
  layoutPreference?: LayoutPreference;
  onLayoutPreferenceChange?: (next: LayoutPreference) => void;
  onPricingSaved: () => void;
}

type SettingsSection = "pricing" | "tools" | "workspaces" | "security" | "sync" | "integrations";

interface EditablePriceRow {
  model: string;
  currency: "USD" | "CNY";
  input: string;
  output: string;
  cacheHit: string;
  cacheWrite: string;
  cacheWriteLong: string;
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
    model: row.model,
    currency: row.currency?.toUpperCase() === "CNY" ? "CNY" : "USD",
    input: row.input != null ? String(row.input) : "",
    output: row.output != null ? String(row.output) : "",
    cacheHit: row.cacheHit != null ? String(row.cacheHit) : "",
    cacheWrite: row.cacheWrite != null ? String(row.cacheWrite) : "",
    cacheWriteLong: row.cacheWriteLong != null ? String(row.cacheWriteLong) : "",
  };
}

function parseOptionalRate(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

const SECTION_TABS: { id: SettingsSection; label: string }[] = [
  { id: "pricing", label: "通用与价目" },
  { id: "tools", label: "工具与 WSL" },
  { id: "workspaces", label: "工作区别名" },
  { id: "sync", label: "多设备同步" },
  { id: "integrations", label: "Kimi 与 CC Switch" },
  { id: "security", label: "隐私与安全" },
];

export function SettingsPage({
  devices,
  initialSection = "general",
  layoutPreference = "auto",
  onLayoutPreferenceChange,
  onPricingSaved,
}: SettingsPageProps) {
  const [section, setSection] = useState<SettingsSection>(
    initialSection === "sync" ? "sync" : "pricing",
  );

  useEffect(() => {
    if (initialSection === "sync") setSection("sync");
  }, [initialSection]);
  const [visibilityDevice, setVisibilityDevice] = useState<string>("local");
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [wslInfo, setWslInfo] = useState<WslDistrosResponse | null>(null);
  const [wslProbing, setWslProbing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [fxRateInput, setFxRateInput] = useState("6.67");
  const [scanIntervalInput, setScanIntervalInput] = useState("300");
  const [includeWsl, setIncludeWsl] = useState(false);
  const [skipSyncedDistros, setSkipSyncedDistros] = useState(true);
  const [selectedDistros, setSelectedDistros] = useState<string[]>([]);
  const [rows, setRows] = useState<EditablePriceRow[]>([]);
  const [modelAliases, setModelAliases] = useState<Record<string, string>>({});
  const [hiddenTools, setHiddenTools] = useState<string[]>([]);
  const [workspaceAliases, setWorkspaceAliases] = useState<Record<string, string>>({});
  const [newWsKey, setNewWsKey] = useState("");
  const [newWsAlias, setNewWsAlias] = useState("");
  const [catalogSearch, setCatalogSearch] = useState("");
  const [modelsDevQuery, setModelsDevQuery] = useState("");
  const [modelsDevPrices, setModelsDevPrices] = useState<ModelsDevPriceItem[]>([]);
  const [versionInfo, setVersionInfo] = useState<{
    ok: boolean;
    currentVersion: string;
    latestVersion: string | null;
    hasUpdate: boolean;
    releaseUrl: string;
    error: string | null;
  } | null>(null);
  const [checkingVersion, setCheckingVersion] = useState(false);
  const [saving, setSaving] = useState(false);
  const [wslSaving, setWslSaving] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(
    null,
  );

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

  const probeWsl = async () => {
    setWslProbing(true);
    try {
      const info = await fetchWslDistros();
      setWslInfo(info);
    } catch {
      /* ignore probe errors */
    } finally {
      setWslProbing(false);
    }
  };

  useEffect(() => {
    if (section === "tools" && wslInfo === null && !wslProbing) {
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
    setRows((prev) => {
      if (prev.some((r) => r.model.trim() === entry.id)) return prev;
      return [
        ...prev,
        {
          model: entry.id,
          currency: entry.currency.toUpperCase() === "CNY" ? "CNY" : "USD",
          input: String(entry.input),
          output: String(entry.output),
          cacheHit: String(entry.cacheHit),
          cacheWrite: entry.cacheWrite != null ? String(entry.cacheWrite) : "",
          cacheWriteLong: entry.cacheWriteLong != null ? String(entry.cacheWriteLong) : "",
        },
      ];
    });
  };

  const importModelsDevPrice = (item: ModelsDevPriceItem) => {
    setRows((prev) => {
      if (prev.some((r) => r.model.trim() === item.id)) return prev;
      return [
        ...prev,
        {
          model: item.id,
          currency: "USD",
          input: item.inputUsd != null ? String(item.inputUsd) : "",
          output: item.outputUsd != null ? String(item.outputUsd) : "",
          cacheHit: "",
          cacheWrite: "",
          cacheWriteLong: "",
        },
      ];
    });
    setSaveFeedback({
      kind: "ok",
      text: `已将 ${item.id}（USD）加入自定义价格草稿，点击右上角「保存配置」后生效`,
    });
  };

  useEffect(() => {
    if (section !== "pricing") return undefined;
    const timer = window.setTimeout(() => {
      const sp = new URLSearchParams({ limit: "30" });
      if (modelsDevQuery.trim()) sp.set("q", modelsDevQuery.trim());
      fetchJson<{ items?: ModelsDevPriceItem[] }>(`/api/kimi-config/catalog/prices?${sp.toString()}`)
        .then((res) => setModelsDevPrices(res.items ?? []))
        .catch(() => {});
    }, 200);
    return () => window.clearTimeout(timer);
  }, [section, modelsDevQuery]);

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

  const toggleHiddenTool = async (toolId: string) => {
    if (settings?.readOnly) return;
    const dev = activeVisibilityDevice;
    const currentlyHidden = isToolHiddenForDevice(hiddenTools, toolId, dev);
    const scopedKey = `${dev}:${toolId}`;
    const nextHidden = currentlyHidden
      ? hiddenTools.filter((id) => id !== scopedKey && (dev !== "local" || id !== toolId))
      : [...hiddenTools, scopedKey];
    setHiddenTools(nextHidden);
    try {
      await saveUiSettings({ hiddenTools: nextHidden, workspaceAliases });
      onPricingSaved();
    } catch {
      setHiddenTools(hiddenTools);
    }
  };

  const handleApplyWsl = async (
    nextEnabled: boolean,
    nextDistros: string[],
    nextSkipSynced = skipSyncedDistros,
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
        text: nextEnabled
          ? "已热启用 WSL 扫描并触发后台增量扫描，无需重启客户端"
          : "已热关闭 WSL 扫描，恢复仅扫描本机目录",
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

  const toggleDistroSelection = (name: string) => {
    const next = selectedDistros.includes(name)
      ? selectedDistros.filter((d) => d !== name)
      : [...selectedDistros, name];
    setSelectedDistros(next);
    if (includeWsl) {
      void handleApplyWsl(true, next);
    }
  };

  const addWorkspaceAlias = async () => {
    if (settings?.readOnly) return;
    const key = newWsKey.trim();
    const alias = newWsAlias.trim();
    if (!key || !alias) return;
    const nextAliases = { ...workspaceAliases, [key]: alias };
    setWorkspaceAliases(nextAliases);
    setNewWsKey("");
    setNewWsAlias("");
    try {
      await saveUiSettings({ hiddenTools, workspaceAliases: nextAliases });
      setSaveFeedback({ kind: "ok", text: "已保存工作区别名" });
      onPricingSaved();
    } catch {
      setWorkspaceAliases(workspaceAliases);
    }
  };

  const removeWorkspaceAlias = async (key: string) => {
    if (settings?.readOnly) return;
    const nextAliases = { ...workspaceAliases };
    delete nextAliases[key];
    setWorkspaceAliases(nextAliases);
    try {
      await saveUiSettings({ hiddenTools, workspaceAliases: nextAliases });
      onPricingSaved();
    } catch {
      setWorkspaceAliases(workspaceAliases);
    }
  };

  const handleSaveGeneralAndPricing = async () => {
    const fx = Number(fxRateInput);
    if (!Number.isFinite(fx) || fx <= 0 || fx > 1000) {
      setSaveFeedback({ kind: "err", text: "汇率必须为 0 ~ 1000 之间的有效数字" });
      return;
    }
    const scanSec = Math.round(Number(scanIntervalInput));
    if (!Number.isFinite(scanSec) || scanSec < 15 || scanSec > 3600) {
      setSaveFeedback({ kind: "err", text: "兜底全量巡检间隔需在 15 ~ 3600 秒之间" });
      return;
    }
    const cleaned: CustomPrice[] = [];
    for (const row of rows) {
      const model = row.model.trim();
      if (!model) continue;
      cleaned.push({
        model,
        currency: row.currency,
        input: parseOptionalRate(row.input),
        output: parseOptionalRate(row.output),
        cacheHit: parseOptionalRate(row.cacheHit),
        cacheWrite: parseOptionalRate(row.cacheWrite),
        cacheWriteLong: parseOptionalRate(row.cacheWriteLong),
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
      await saveAppSettings({ scanIntervalSec: scanSec });
      setSaveFeedback({
        kind: "ok",
        text: "已保存定价与巡检配置，所有页面费用已按新规则实时重算",
      });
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

  if (loading && !settings) {
    return (
      <div className="space-y-4">
        <div className="skeleton h-12 w-full" />
        <div className="skeleton h-64 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-4 lg:grid lg:grid-cols-[190px_minmax(0,1fr)] lg:items-start lg:gap-6 lg:space-y-0">
      {/* Desktop Left Secondary Sub-Rail + Narrow Horizontal Pill Tabs */}
      <aside className="space-y-2 lg:sticky lg:top-2">
        <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border/70 bg-secondary/40 p-1 lg:flex-col lg:items-stretch lg:border-0 lg:bg-transparent lg:p-0">
          {SECTION_TABS.map((tab) => {
            const active = section === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setSection(tab.id);
                  setSaveFeedback(null);
                }}
                className={`rounded-md px-3 py-1.5 text-left text-xs font-medium transition-colors ${
                  active
                    ? "bg-primary/12 text-foreground ring-1 ring-primary/30"
                    : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        {settings?.dataDir ? (
          <div className="hidden rounded-md border border-border/50 bg-secondary/20 px-2.5 py-2 lg:block">
            <div className="text-[10px] font-medium text-muted-foreground">数据目录</div>
            <div className="mt-0.5 break-all font-mono text-[10px] text-foreground/80">
              {settings.dataDir}
            </div>
          </div>
        ) : null}
      </aside>

      <div className="min-w-0 max-w-[960px] space-y-4">
      {error ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          {error}
        </div>
      ) : null}

      {saveFeedback ? (
        <div
          className={`rounded-md px-3 py-2 text-xs ${
            saveFeedback.kind === "ok"
              ? "border border-success/40 bg-success/10 text-success"
              : "border border-destructive/40 bg-destructive/10 text-destructive"
          }`}
        >
          {saveFeedback.text}
        </div>
      ) : null}

      {/* Section 1: General & Pricing */}
      {section === "pricing" ? (
        <>
          <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 pb-3">
              <div>
                <h2 className="t-label">通用参数与模型定价</h2>
                <p className="mt-0.5 t-caption">
                  费用在查询时实时计算，修改汇率和模型单价后立即生效，无需重扫本地日志（单位：每百万 Token）
                </p>
              </div>
              <button
                type="button"
                disabled={saving || Boolean(settings?.readOnly)}
                onClick={() => void handleSaveGeneralAndPricing()}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-45"
              >
                <IconCheck size={13} />
                <span>{saving ? "保存中..." : "保存配置"}</span>
              </button>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              {onLayoutPreferenceChange ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-secondary/25 px-3 py-2 sm:col-span-2">
                  <div>
                    <div className="text-xs font-medium text-foreground">界面布局模式</div>
                    <div className="t-caption">
                      桌面客户端默认使用左侧分组导航与自定义标题栏，浏览器默认使用顶栏；可随时手动切换
                    </div>
                  </div>
                  <div className="inline-flex rounded-md border border-border/80 bg-background p-0.5 text-xs">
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
                        className={`rounded px-2.5 py-1 font-medium transition-colors ${
                          layoutPreference === val
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center gap-2.5">
                <label className="text-xs font-medium text-foreground" htmlFor="dm-fx-rate">
                  参考汇率（1 USD = CNY）
                </label>
                <input
                  id="dm-fx-rate"
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={fxRateInput}
                  disabled={Boolean(settings?.readOnly)}
                  onChange={(e) => setFxRateInput(e.target.value)}
                  className="h-8 w-28 rounded-md border border-border/80 bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary num"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <label className="text-xs font-medium text-foreground" htmlFor="dm-scan-interval">
                  兜底全量巡检间隔（秒）
                </label>
                <input
                  id="dm-scan-interval"
                  type="number"
                  step="15"
                  min="15"
                  max="3600"
                  value={scanIntervalInput}
                  disabled={Boolean(settings?.readOnly)}
                  onChange={(e) => setScanIntervalInput(e.target.value)}
                  className="h-8 w-24 rounded-md border border-border/80 bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary num"
                />
                <span className="t-caption">日常依赖文件监听实时增量</span>
              </div>
            </div>

            <div className="mt-5">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  自定义价格覆盖（{rows.length} 条）
                </span>
                <button
                  type="button"
                  disabled={Boolean(settings?.readOnly)}
                  onClick={addEmptyRow}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-45"
                >
                  <IconPlus size={12} />
                  <span>新增模型单价</span>
                </button>
              </div>

              {rows.length === 0 ? (
                <div className="rounded-md border border-dashed border-border/60 py-6 text-center text-xs text-muted-foreground">
                  当前全部使用内置价目表；可点击上方「新增模型单价」或从下方内置价目表一键覆盖。
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                        <th className="py-2 pr-2 font-medium">模型名 / 规则 ID</th>
                        <th className="w-20 py-2 px-1.5 font-medium">币种</th>
                        <th className="w-20 py-2 px-1.5 font-medium">输入 /M</th>
                        <th className="w-20 py-2 px-1.5 font-medium">输出 /M</th>
                        <th className="w-20 py-2 px-1.5 font-medium">缓存读 /M</th>
                        <th className="w-20 py-2 px-1.5 font-medium">缓存写 /M</th>
                        <th className="w-20 py-2 px-1.5 font-medium">长缓存写 /M</th>
                        <th className="w-10 py-2 pl-1.5 text-right font-medium" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/45">
                      {rows.map((row, idx) => (
                        <tr key={idx}>
                          <td className="py-1.5 pr-2">
                            <input
                              type="text"
                              value={row.model}
                              placeholder="如 claude-sonnet-4-5"
                              onChange={(e) => updateRow(idx, { model: e.target.value })}
                              className="h-7 w-full rounded border border-border/80 bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-primary"
                            />
                          </td>
                          <td className="py-1.5 px-1.5">
                            <SingleSelect
                              ariaLabel="币种"
                              value={row.currency}
                              onChange={(val) =>
                                updateRow(idx, {
                                  currency: val === "CNY" ? "CNY" : "USD",
                                })
                              }
                              options={[
                                { value: "USD", label: "USD" },
                                { value: "CNY", label: "CNY" },
                              ]}
                              className="h-7 w-full"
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
                                value={row[field]}
                                placeholder="—"
                                onChange={(e) => updateRow(idx, { [field]: e.target.value })}
                                className="h-7 w-full rounded border border-border/80 bg-background px-2 text-xs text-foreground outline-none focus:border-primary num"
                              />
                            </td>
                          ))}
                          <td className="py-1.5 pl-1.5 text-right">
                            <button
                              type="button"
                              aria-label="删除此行"
                              onClick={() => removeRow(idx)}
                              className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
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

          {/* models.dev Searchable Price Import */}
          <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="t-label">models.dev 目录价格检索与一键导入</h2>
                <p className="t-caption">
                  检索本地缓存的 models.dev 价格（USD / 百万 Token），一键导入上方自定义价格覆盖表
                </p>
              </div>
              <div className="relative">
                <IconSearch
                  size={13}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                />
                <input
                  type="text"
                  value={modelsDevQuery}
                  onChange={(e) => setModelsDevQuery(e.target.value)}
                  placeholder="搜索 models.dev 模型或提供商..."
                  className="h-8 w-56 rounded-md border border-border/80 bg-background pl-8 pr-2.5 text-xs text-foreground outline-none focus:border-primary"
                />
              </div>
            </div>
            {modelsDevPrices.length === 0 ? (
              <div className="py-4 text-center text-xs text-muted-foreground">
                暂无匹配的价格条目（可在「Kimi 与 CC Switch」页刷新 models.dev 目录）
              </div>
            ) : (
              <div className="max-h-56 overflow-auto rounded-md border border-border/60">
                <table className="w-full border-collapse text-xs">
                  <thead className="sticky top-0 bg-secondary/90">
                    <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                      <th className="py-1.5 pl-3 pr-2 font-medium">模型 ID</th>
                      <th className="py-1.5 px-2 font-medium">提供商</th>
                      <th className="py-1.5 px-2 text-right font-medium">输入 ($/M)</th>
                      <th className="py-1.5 px-2 text-right font-medium">输出 ($/M)</th>
                      <th className="py-1.5 pl-2 pr-3 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/45">
                    {modelsDevPrices.map((item) => (
                      <tr key={`${item.provider}:${item.id}`} className="hover:bg-secondary/35">
                        <td className="py-1.5 pl-3 pr-2 font-mono text-foreground">{item.id}</td>
                        <td className="py-1.5 px-2 text-muted-foreground">{item.providerName}</td>
                        <td className="py-1.5 px-2 text-right num text-foreground">
                          {item.inputUsd ?? "—"}
                        </td>
                        <td className="py-1.5 px-2 text-right num text-foreground">
                          {item.outputUsd ?? "—"}
                        </td>
                        <td className="py-1.5 pl-2 pr-3 text-right">
                          <button
                            type="button"
                            disabled={Boolean(settings?.readOnly)}
                            onClick={() => importModelsDevPrice(item)}
                            className="rounded border border-border/80 bg-card px-2 py-0.5 text-[11px] text-muted-foreground hover:border-primary/50 hover:text-foreground disabled:opacity-40"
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

          {/* Built-in price catalog reference */}
          <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="t-label">内置参考价目表</h2>
                <p className="t-caption num">共 {settings?.catalog.length ?? 0} 条内置定价规则</p>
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
                  className="h-8 w-52 rounded-md border border-border/80 bg-background pl-8 pr-2.5 text-xs text-foreground outline-none focus:border-primary"
                />
              </div>
            </div>

            <div className="max-h-72 overflow-auto rounded-md border border-border/60">
              <table className="w-full border-collapse text-xs">
                <thead className="sticky top-0 bg-secondary/90 backdrop-blur-xs">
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
                <tbody className="divide-y divide-border/45">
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
                          className="rounded border border-border/80 bg-card px-2 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground disabled:opacity-40"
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
        </>
      ) : null}

      {/* Section 2: Tools & WSL */}
      {section === "tools" ? (
        <>
          <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 pb-3">
              <div>
                <h2 className="t-label">WSL 发行版自动扫描（热生效）</h2>
                <p className="mt-0.5 t-caption">
                  默认关闭以保证本机秒开与零跨边界权限噪声；开启后实时挂载所选 WSL 发行版可读目录，无需重启。
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={wslProbing}
                  onClick={() => void probeWsl()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
                >
                  <IconRefresh size={12} className={wslProbing ? "animate-spin" : ""} />
                  <span>{wslProbing ? "探测中..." : "探测发行版"}</span>
                </button>
                <button
                  type="button"
                  disabled={wslSaving || Boolean(settings?.readOnly)}
                  onClick={() => void handleApplyWsl(!includeWsl, selectedDistros)}
                  className={`inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors disabled:opacity-45 ${
                    includeWsl
                      ? "border border-success/40 bg-success/15 text-success hover:bg-success/20"
                      : "bg-primary text-primary-foreground hover:opacity-90"
                  }`}
                >
                  <span>
                    {wslSaving
                      ? "应用中..."
                      : includeWsl
                        ? "已开启 WSL 扫描（点击关闭）"
                        : "开启 WSL 扫描"}
                  </span>
                </button>
              </div>
            </div>

            <div className="mt-3 space-y-2.5 text-xs">
              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-md border border-border/60 bg-secondary/25 px-3 py-2">
                <div>
                  <div className="font-medium text-foreground">
                    跳过已通过多设备同步覆盖的 WSL 工具来源（防重复计数）
                  </div>
                  <div className="t-caption">
                    若 WSL 发行版自身已运行 DoraMonitor 并同步了某工具，自动跳过该工具的 UNC 扫描，保留其余未同步工具。
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={skipSyncedDistros}
                  disabled={wslSaving || Boolean(settings?.readOnly)}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setSkipSyncedDistros(next);
                    if (includeWsl) {
                      void handleApplyWsl(true, selectedDistros, next);
                    } else {
                      void handleApplyWsl(false, selectedDistros, next);
                    }
                  }}
                  className="h-4 w-4 accent-primary"
                />
              </label>

              {wslInfo && !wslInfo.supported ? (
                <div className="rounded-md bg-secondary/40 px-3 py-2 text-muted-foreground">
                  当前非 Windows 宿主机，无需 WSL 桥接探测。
                </div>
              ) : wslInfo && wslInfo.distros.length > 0 ? (
                <>
                  <div className="t-caption">
                    检测到 {wslInfo.distros.length} 个已注册 WSL 发行版（不勾选表示扫描全部可读发行版）：
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {wslInfo.distros.map((d) => {
                      const picked = selectedDistros.includes(d.name);
                      return (
                        <button
                          key={d.name}
                          type="button"
                          disabled={wslSaving || Boolean(settings?.readOnly)}
                          onClick={() => toggleDistroSelection(d.name)}
                          className={`flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-left transition-colors ${
                            picked
                              ? "border-primary/60 bg-primary/10"
                              : "border-border/70 bg-secondary/30 hover:bg-secondary/50"
                          }`}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 font-medium text-foreground">
                              <span>{d.name}</span>
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] ${
                                  d.reachable
                                    ? "bg-success/15 text-success"
                                    : "bg-secondary text-muted-foreground"
                                }`}
                              >
                                {d.reachable
                                  ? `${d.readableHomes.length} 个可读主目录`
                                  : "休眠或不可读"}
                              </span>
                            </div>
                            {d.readableHomes.length > 0 ? (
                              <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
                                {d.readableHomes.join(" ; ")}
                              </div>
                            ) : null}
                            {d.coveredTools && d.coveredTools.length > 0 ? (
                              <div className="mt-0.5 truncate text-[10px] text-primary">
                                已同步覆盖：{d.coveredTools.join(", ")}
                              </div>
                            ) : null}
                          </div>
                          <span className="shrink-0 text-[11px] text-primary">
                            {picked ? "已限定" : "自动"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </>
              ) : (
                <div className="rounded-md bg-secondary/40 px-3 py-2 text-muted-foreground">
                  {wslProbing ? "正在读取 WSL 注册表..." : "未检测到可用的 WSL 发行版。"}
                </div>
              )}
            </div>
          </section>

          <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="t-label">工具可见性与扫描路径</h2>
                <p className="mt-0.5 t-caption">
                  隐藏工具仅作用于「总览」和「洞察」默认视图（采用设备级{" "}
                  <code className="font-mono">&lt;device&gt;:&lt;tool&gt;</code>{" "}
                  键），不影响后台采集与多设备汇总；显式选中该工具时仍可查看。
                </p>
              </div>
              {deviceList.length > 1 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  {deviceList.map((dev) => {
                    const active = dev.id === activeVisibilityDevice;
                    return (
                      <button
                        key={dev.id}
                        type="button"
                        onClick={() => setVisibilityDevice(dev.id)}
                        className={`rounded-md border px-2.5 py-1 text-[11px] transition-colors ${
                          active
                            ? "border-primary/60 bg-primary/12 font-medium text-primary"
                            : "border-border/70 bg-secondary/40 text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {dev.label}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
            <div className="mt-3 divide-y divide-border/45 text-xs">
              {(settings?.sources ?? []).map((src) => {
                const isHidden = isToolHiddenForDevice(
                  hiddenTools,
                  src.id,
                  activeVisibilityDevice,
                );
                return (
                  <div
                    key={src.id}
                    className="flex flex-col gap-1.5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="flex items-center gap-2.5">
                      <ProviderMark tool={src.id} label={src.label} size={16} />
                      <span className="font-medium text-foreground">{src.label}</span>
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {src.overrideEnv}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 sm:max-w-[65%]">
                      <span
                        className="truncate font-mono text-[11px] text-muted-foreground"
                        title={src.roots.join(" ; ")}
                      >
                        {src.roots.length > 0 ? src.roots.join(" ; ") : "未配置"}
                      </span>
                      <button
                        type="button"
                        disabled={Boolean(settings?.readOnly)}
                        onClick={() => void toggleHiddenTool(src.id)}
                        className={`shrink-0 rounded-md border px-2 py-0.5 text-[11px] transition-colors disabled:opacity-40 ${
                          isHidden
                            ? "border-border bg-secondary text-muted-foreground"
                            : "border-primary/40 bg-primary/12 text-primary"
                        }`}
                      >
                        {isHidden ? "已隐藏" : "看板显示"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </>
      ) : null}

      {/* Section 3: Workspace Aliases */}
      {section === "workspaces" ? (
        <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
          <h2 className="t-label">本机工作区别名</h2>
          <p className="mt-0.5 t-caption">
            将冗长或匿名化的工作区键映射为易读名称，立即同步至总览、洞察与会话列表。
          </p>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={newWsKey}
              disabled={Boolean(settings?.readOnly)}
              onChange={(e) => setNewWsKey(e.target.value)}
              placeholder="工作区键（如 D:\DoraMonitor-rewrite）"
              className="h-8 min-w-[220px] flex-1 rounded-md border border-border/80 bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary"
            />
            <input
              type="text"
              value={newWsAlias}
              disabled={Boolean(settings?.readOnly)}
              onChange={(e) => setNewWsAlias(e.target.value)}
              placeholder="自定义显示名称"
              className="h-8 w-44 rounded-md border border-border/80 bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary"
            />
            <button
              type="button"
              disabled={Boolean(settings?.readOnly) || !newWsKey.trim() || !newWsAlias.trim()}
              onClick={() => void addWorkspaceAlias()}
              className="inline-flex h-8 items-center gap-1 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
            >
              <IconPlus size={12} />
              <span>添加别名</span>
            </button>
          </div>

          {Object.keys(workspaceAliases).length === 0 ? (
            <div className="mt-4 rounded-md border border-dashed border-border/60 py-8 text-center text-xs text-muted-foreground">
              尚未配置工作区别名，也可在「洞察」页面左侧工作区面板中直接重命名。
            </div>
          ) : (
            <div className="mt-4 space-y-1.5 text-xs">
              {Object.entries(workspaceAliases).map(([key, alias]) => (
                <div
                  key={key}
                  className="flex items-center justify-between gap-2 rounded-md bg-secondary/40 px-3 py-2"
                >
                  <div className="min-w-0">
                    <span className="font-medium text-foreground">{alias}</span>
                    <span className="ml-2 truncate font-mono text-[10px] text-muted-foreground">
                      {key}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={Boolean(settings?.readOnly)}
                    onClick={() => void removeWorkspaceAlias(key)}
                    aria-label="删除别名"
                    className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive disabled:opacity-40"
                  >
                    <IconTrash size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}

      {section === "sync" ? (
        <SyncSettingsPanel readOnly={Boolean(settings?.readOnly)} onChanged={onPricingSaved} />
      ) : null}

      {section === "integrations" ? (
        <KimiAndBridgePanel readOnly={Boolean(settings?.readOnly)} />
      ) : null}

      {/* Section 4: Privacy & Security */}
      {section === "security" ? (
        <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
          <h2 className="t-label">本机隐私与安全防护</h2>
          <p className="mt-0.5 t-caption">
            以下安全边界均在 Rust 服务端强制执行，无需额外配置。
          </p>
          <div className="mt-3 grid grid-cols-1 gap-2.5 text-xs sm:grid-cols-2">
            {[
              {
                title: "纯回环监听（127.0.0.1）",
                desc: "仅绑定本机 IPv4 Loopback，拒绝任何非本机 Host 请求（HTTP 421）。",
              },
              {
                title: "写接口 Origin 同源校验",
                desc: "所有 POST / PUT / DELETE 写请求校验 Origin 头，跨站伪造直接返回 HTTP 403。",
              },
              {
                title: "会话正文零落库 + 密钥脱敏",
                desc: "SQLite 永不保存对话正文；按需预览时自动抹除 PEM 私钥、API Key、Bearer Token。",
              },
              {
                title: "接口零明文秘密回显",
                desc: "所有密钥与同步口令仅落盘本地配置，GET /api/settings 仅返回 has* 布尔状态。",
              },
            ].map((item) => (
              <div
                key={item.title}
                className="rounded-md border border-border/60 bg-secondary/35 p-3"
              >
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <span className="inline-block h-2 w-2 rounded-full bg-success" />
                  <span>{item.title}</span>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                  {item.desc}
                </p>
              </div>
            ))}
          </div>
          <div className="mt-3 rounded-md border border-border/60 bg-secondary/35 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-medium text-foreground">版本检查（仅手动触发，不自动联网）</div>
                <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                  DoraMonitor 永不在后台静默联网检查更新。你可以随时手动查询 GitHub Releases 最新稳定版本。
                </p>
              </div>
              <button
                type="button"
                disabled={checkingVersion}
                onClick={() => {
                  setCheckingVersion(true);
                  fetchJson<{
                    ok: boolean;
                    currentVersion: string;
                    latestVersion: string | null;
                    hasUpdate: boolean;
                    releaseUrl: string;
                    error: string | null;
                  }>("/api/version-check")
                    .then(setVersionInfo)
                    .catch(() =>
                      setVersionInfo({
                        ok: false,
                        currentVersion: "0.1.0",
                        latestVersion: null,
                        hasUpdate: false,
                        releaseUrl: "https://github.com/DoraJasmine/DoraMonitor/releases",
                        error: "network_unreachable",
                      }),
                    )
                    .finally(() => setCheckingVersion(false));
                }}
                className="h-8 shrink-0 rounded-md border border-border/80 bg-card px-3 text-xs text-foreground hover:bg-secondary disabled:opacity-45"
              >
                {checkingVersion ? "查询中..." : "检查更新"}
              </button>
            </div>
            {versionInfo ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-border/50 pt-2 text-[11px]">
                <span className="font-mono text-muted-foreground">
                  当前 v{versionInfo.currentVersion}
                </span>
                {versionInfo.ok && versionInfo.latestVersion ? (
                  versionInfo.hasUpdate ? (
                    <>
                      <span className="rounded bg-primary/15 px-1.5 py-0.5 font-medium text-primary">
                        发现新版本 v{versionInfo.latestVersion}
                      </span>
                      <a
                        href={versionInfo.releaseUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-primary underline hover:opacity-80"
                      >
                        打开 GitHub Releases →
                      </a>
                    </>
                  ) : (
                    <span className="text-success">✓ 已是最新版本</span>
                  )
                ) : (
                  <span className="text-muted-foreground">
                    无法连接 GitHub Releases（{versionInfo.error || "离线模式"}）
                  </span>
                )}
              </div>
            ) : null}
          </div>
        </section>
      ) : null}
      </div>
    </div>
  );
}
