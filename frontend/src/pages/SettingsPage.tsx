import { useEffect, useMemo, useState } from "react";
import type { CatalogEntry, CustomPrice, SettingsResponse } from "../types";
import { fetchSettings, savePricingSettings, saveUiSettings } from "../lib/api";
import { ProviderMark } from "../components/ProviderMark";
import { SingleSelect } from "../components/FilterDropdown";
import { IconCheck, IconPlus, IconSearch, IconTrash } from "../components/Icons";

interface SettingsPageProps {
  onPricingSaved: () => void;
}

interface EditablePriceRow {
  model: string;
  currency: "USD" | "CNY";
  input: string;
  output: string;
  cacheHit: string;
  cacheWrite: string;
}

function toEditable(row: CustomPrice): EditablePriceRow {
  return {
    model: row.model,
    currency: row.currency?.toUpperCase() === "CNY" ? "CNY" : "USD",
    input: row.input != null ? String(row.input) : "",
    output: row.output != null ? String(row.output) : "",
    cacheHit: row.cacheHit != null ? String(row.cacheHit) : "",
    cacheWrite: row.cacheWrite != null ? String(row.cacheWrite) : "",
  };
}

function parseOptionalRate(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function SettingsPage({ onPricingSaved }: SettingsPageProps) {
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [fxRateInput, setFxRateInput] = useState("6.67");
  const [rows, setRows] = useState<EditablePriceRow[]>([]);
  const [modelAliases, setModelAliases] = useState<Record<string, string>>({});
  const [hiddenTools, setHiddenTools] = useState<string[]>([]);
  const [workspaceAliases, setWorkspaceAliases] = useState<Record<string, string>>({});
  const [catalogSearch, setCatalogSearch] = useState("");
  const [saving, setSaving] = useState(false);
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

  const filteredCatalog = useMemo(() => {
    const list = settings?.catalog ?? [];
    const q = catalogSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter((entry) => entry.id.toLowerCase().includes(q));
  }, [settings, catalogSearch]);

  const addEmptyRow = () => {
    setRows((prev) => [
      ...prev,
      { model: "", currency: "USD", input: "", output: "", cacheHit: "", cacheWrite: "" },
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
        },
      ];
    });
  };

  const updateRow = (index: number, patch: Partial<EditablePriceRow>) => {
    setRows((prev) => prev.map((row, idx) => (idx === index ? { ...row, ...patch } : row)));
  };

  const removeRow = (index: number) => {
    setRows((prev) => prev.filter((_, idx) => idx !== index));
  };

  const toggleHiddenTool = async (toolId: string) => {
    if (settings?.readOnly) return;
    const nextHidden = hiddenTools.includes(toolId)
      ? hiddenTools.filter((id) => id !== toolId)
      : [...hiddenTools, toolId];
    setHiddenTools(nextHidden);
    try {
      await saveUiSettings({ hiddenTools: nextHidden, workspaceAliases });
      onPricingSaved();
    } catch {
      setHiddenTools(hiddenTools);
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

  const handleSave = async () => {
    const fx = Number(fxRateInput);
    if (!Number.isFinite(fx) || fx <= 0 || fx > 1000) {
      setSaveFeedback({ kind: "err", text: "汇率必须为 0 ~ 1000 之间的有效数字" });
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
      setSaveFeedback({ kind: "ok", text: "已保存定价配置，所有页面费用已按新规则实时重算" });
      onPricingSaved();
    } catch (err: unknown) {
      setSaveFeedback({
        kind: "err",
        text: err instanceof Error ? `保存失败：${err.message}` : "保存定价配置失败",
      });
    } finally {
      setSaving(false);
    }
  };

  if (loading && !settings) {
    return (
      <div className="space-y-4">
        <div className="skeleton h-40 w-full" />
        <div className="skeleton h-64 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {error ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          {error}
        </div>
      ) : null}

      {/* Pricing & FX section */}
      <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 pb-3">
          <div>
            <h2 className="t-label">汇率与自定义模型定价</h2>
            <p className="mt-0.5 t-caption">
              费用在查询时实时计算，修改汇率和模型单价后立即生效，无需重扫本地日志（单位：每百万 Token）
            </p>
          </div>
          <button
            type="button"
            disabled={saving || Boolean(settings?.readOnly)}
            onClick={() => void handleSave()}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-45"
          >
            <IconCheck size={13} />
            <span>{saving ? "保存中..." : "保存定价配置"}</span>
          </button>
        </div>

        {saveFeedback ? (
          <div
            className={`mt-3 rounded-md px-3 py-2 text-xs ${
              saveFeedback.kind === "ok"
                ? "border border-success/40 bg-success/10 text-success"
                : "border border-destructive/40 bg-destructive/10 text-destructive"
            }`}
          >
            {saveFeedback.text}
          </div>
        ) : null}

        <div className="mt-4 flex flex-wrap items-center gap-3">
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
          <span className="t-caption">
            配置文件：<span className="font-mono">{settings?.pricingFile ?? "未启用"}</span>
          </span>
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
                    <th className="w-24 py-2 px-1.5 font-medium">输入 /M</th>
                    <th className="w-24 py-2 px-1.5 font-medium">输出 /M</th>
                    <th className="w-24 py-2 px-1.5 font-medium">缓存读 /M</th>
                    <th className="w-24 py-2 px-1.5 font-medium">缓存写 /M</th>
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
                      {(["input", "output", "cacheHit", "cacheWrite"] as const).map((field) => (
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

      {/* Local paths & sources info */}
      <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
        <h2 className="t-label">本地数据目录与 8 工具扫描路径</h2>
        <dl className="mt-3 grid grid-cols-[120px_minmax(0,1fr)] gap-x-4 gap-y-2 rounded-md bg-secondary/40 p-3 text-xs">
          <dt className="text-muted-foreground">SQLite 数据目录</dt>
          <dd className="break-all font-mono text-foreground">{settings?.dataDir}</dd>
          <dt className="text-muted-foreground">WSL 自动扫描</dt>
          <dd className="text-foreground">
            {settings?.includeWsl ? (
              <span className="text-success">已开启</span>
            ) : (
              <span>
                已关闭（默认仅扫描本机；如需开启可设置环境变量{" "}
                <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px]">
                  DORAMONITOR_REWRITE_INCLUDE_WSL=1
                </code>{" "}
                或在 <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px]">config.json</code>{" "}
                中配置 <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[11px]">&quot;includeWsl&quot;: true</code>）
              </span>
            )}
          </dd>
        </dl>

        <div className="mt-3 divide-y divide-border/45 text-xs">
          {(settings?.sources ?? []).map((src) => {
            const isHidden = hiddenTools.includes(src.id);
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
                    title="控制是否在总览与洞察默认展示（不影响后台采集）"
                  >
                    {isHidden ? "已隐藏" : "看板显示"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {Object.keys(workspaceAliases).length > 0 ? (
          <div className="mt-4 border-t border-border/60 pt-3">
            <div className="mb-2 text-xs font-medium text-foreground">
              本机工作区别名（{Object.keys(workspaceAliases).length} 条）
            </div>
            <div className="space-y-1.5 text-xs">
              {Object.entries(workspaceAliases).map(([key, alias]) => (
                <div
                  key={key}
                  className="flex items-center justify-between gap-2 rounded-md bg-secondary/40 px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <span className="font-medium text-foreground">{alias}</span>
                    <span className="ml-2 truncate font-mono text-[10px] text-muted-foreground">
                      {key}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void removeWorkspaceAlias(key)}
                    aria-label="删除别名"
                    className="rounded p-1 text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                  >
                    <IconTrash size={12} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
