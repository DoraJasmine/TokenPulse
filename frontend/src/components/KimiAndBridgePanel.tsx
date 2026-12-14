import { useCallback, useEffect, useState } from "react";
import { fetchJson } from "../lib/api";
import { SingleSelect } from "./FilterDropdown";
import { Switch } from "./Switch";
import { IconClose } from "./Icons";

interface RedactedProvider {
  id: string;
  providerType: string;
  baseUrl: string | null;
  hasApiKey: boolean;
  envKeys: string[];
  defaultModel: string | null;
}

interface KimiModelView {
  alias: string;
  provider: string | null;
  model: string | null;
  maxContextSize: number | null;
}

interface KimiConfigView {
  exists: boolean;
  configPath: string;
  defaultModel: string | null;
  secondaryModel: string | null;
  providers: RedactedProvider[];
  models: KimiModelView[];
  providerTypes: string[];
}

interface CatalogProvider {
  id: string;
  name: string;
  api: string | null;
  models: { id: string; name: string; contextLimit: number | null }[];
}

interface CatalogResp {
  source: string;
  fetchedAt: string | null;
  providerCount: number;
  providers: CatalogProvider[];
}

interface CcSwitchSettings {
  enabled: boolean;
  dbPath: string;
  intervalSec: number;
  includeLocal: boolean;
  allowCoexist: boolean;
}

interface BridgeStatus {
  dbPath: string;
  dbExists: boolean;
  doraBridgeRows: number;
  remoteSyncRows: number;
  ledgerRows: number;
  conflictDetected: boolean;
  watermarks?: Record<string, number>;
  settings?: CcSwitchSettings;
}

export function KimiAndBridgePanel({ readOnly }: { readOnly: boolean }) {
  const [kimi, setKimi] = useState<KimiConfigView | null>(null);
  const [catalog, setCatalog] = useState<CatalogResp | null>(null);
  const [bridge, setBridge] = useState<BridgeStatus | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Provider form
  const [provId, setProvId] = useState("");
  const [provType, setProvType] = useState("openai");
  const [provUrl, setProvUrl] = useState("");
  const [provKey, setProvKey] = useState("");
  const [provClearKey, setProvClearKey] = useState(false);
  const [modelAlias, setModelAlias] = useState("");
  const [modelProvider, setModelProvider] = useState("");
  const [modelName, setModelName] = useState("");
  const [modelCtx, setModelCtx] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [secondaryModel, setSecondaryModel] = useState("");

  // CC Switch bridge options (persisted)
  const [bridgeEnabled, setBridgeEnabled] = useState(false);
  const [bridgeDbPath, setBridgeDbPath] = useState("");
  const [bridgeIntervalSec, setBridgeIntervalSec] = useState("300");
  const [includeLocal, setIncludeLocal] = useState(false);
  const [allowCoexist, setAllowCoexist] = useState(false);

  // Confirmation modal for destructive actions
  const [confirmAction, setConfirmAction] = useState<{
    title: string;
    desc: string;
    confirmLabel: string;
    run: () => Promise<void>;
  } | null>(null);

  const loadKimi = useCallback((signal?: AbortSignal) => {
    fetchJson<KimiConfigView>("/api/kimi-config", { signal })
      .then((res) => {
        if (signal?.aborted) return;
        setKimi(res);
        setDefaultModel(res.defaultModel ?? "");
        setSecondaryModel(res.secondaryModel ?? "");
      })
      .catch(() => {});
  }, []);

  const loadCatalog = useCallback((signal?: AbortSignal) => {
    fetchJson<CatalogResp>("/api/kimi-config/catalog", { signal })
      .then((res) => {
        if (!signal?.aborted) setCatalog(res);
      })
      .catch(() => {});
  }, []);

  const loadBridge = useCallback((signal?: AbortSignal) => {
    fetchJson<BridgeStatus>("/api/ccswitch/status", { signal })
      .then((st) => {
        if (signal?.aborted) return;
        setBridge(st);
        if (st.settings) {
          setBridgeEnabled(st.settings.enabled);
          setBridgeDbPath(st.settings.dbPath);
          setBridgeIntervalSec(String(st.settings.intervalSec || 300));
          setIncludeLocal(st.settings.includeLocal);
          setAllowCoexist(st.settings.allowCoexist);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    loadKimi(controller.signal);
    loadCatalog(controller.signal);
    loadBridge(controller.signal);
    return () => controller.abort();
  }, [loadKimi, loadCatalog, loadBridge]);

  useEffect(() => {
    if (!confirmAction) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        setConfirmAction(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmAction, busy]);

  const handleSaveProvider = async () => {
    if (!provId.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const updated = await fetchJson<KimiConfigView>("/api/kimi-config/provider", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: provId.trim(),
          providerType: provType,
          baseUrl: provUrl.trim() || undefined,
          apiKey: provClearKey ? undefined : provKey.trim() || undefined,
          clearApiKey: provClearKey || undefined,
        }),
      });
      setKimi(updated);
      setProvId("");
      setProvUrl("");
      setProvKey("");
      setProvClearKey(false);
      setNotice({ kind: "ok", text: "已通过 toml_edit 保格式保存 Kimi Provider（已自动备份 config.toml）" });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `保存 Provider 失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProvider = async (id: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const updated = await fetchJson<KimiConfigView>("/api/kimi-config/provider/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, confirm: true }),
      });
      setKimi(updated);
      setNotice({ kind: "ok", text: `已删除 Kimi Provider「${id}」（已自动备份 config.toml）` });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `删除 Provider 失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveModel = async () => {
    if (!modelAlias.trim() || !modelProvider.trim() || !modelName.trim()) return;
    setBusy(true);
    setNotice(null);
    try {
      const updated = await fetchJson<KimiConfigView>("/api/kimi-config/model", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          alias: modelAlias.trim(),
          provider: modelProvider.trim(),
          model: modelName.trim(),
          maxContextSize: Number(modelCtx) > 0 ? Number(modelCtx) : undefined,
        }),
      });
      setKimi(updated);
      setModelAlias("");
      setModelName("");
      setModelCtx("");
      setNotice({ kind: "ok", text: "已保存 Kimi 模型别名配置（已自动备份 config.toml）" });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `保存模型失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteModel = async (alias: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const updated = await fetchJson<KimiConfigView>("/api/kimi-config/model/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alias, confirm: true }),
      });
      setKimi(updated);
      setNotice({ kind: "ok", text: `已删除 Kimi 模型别名「${alias}」` });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `删除模型失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveDefaults = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const updated = await fetchJson<KimiConfigView>("/api/kimi-config/defaults", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          defaultModel: defaultModel.trim(),
          secondaryModel: secondaryModel.trim(),
        }),
      });
      setKimi(updated);
      setNotice({ kind: "ok", text: "已更新 Kimi 默认 / 次选模型" });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `保存失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshCatalog = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await fetchJson("/api/kimi-config/catalog/refresh", { method: "POST" });
      loadCatalog();
      setNotice({ kind: "ok", text: "已从 models.dev 刷新并白名单过滤模型目录" });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `刷新目录失败：${err instanceof Error ? err.message : "网络不可达"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveBridgeSettings = async () => {
    const interval = Math.round(Number(bridgeIntervalSec));
    if (!Number.isFinite(interval) || interval < 30 || interval > 86400) {
      setNotice({ kind: "error", text: "后台定时间隔必须为 30 ~ 86400 秒之间的整数" });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      await fetchJson("/api/ccswitch/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: bridgeEnabled,
          dbPath: bridgeDbPath.trim(),
          intervalSec: interval,
          includeLocal,
          allowCoexist,
        }),
      });
      loadBridge();
      setNotice({ kind: "ok", text: "已保存 CC Switch 桥接设置（定时调度已生效）" });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `保存桥接设置失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleBridgeSync = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const report = await fetchJson<{
        paused: boolean;
        pauseReason?: string | null;
        inserted: number;
        updated: number;
        skippedUnchanged: number;
        skippedArchived: number;
        skippedWatermark?: number;
        peerRows?: number;
        localRows?: number;
      }>("/api/ccswitch/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dbPath: bridgeDbPath.trim() || undefined,
          allowCoexist,
          includeLocal,
        }),
      });
      loadBridge();
      if (report.paused) {
        setNotice({
          kind: "error",
          text: `桥接已暂停（检测到 ${report.pauseReason}，为防重复计数已自动保护）`,
        });
      } else {
        setNotice({
          kind: "ok",
          text: `桥接完成（对端 ${report.peerRows ?? 0} 行 / 本机 ${report.localRows ?? 0} 行）：新增 ${report.inserted}、更新 ${report.updated}、未变 ${report.skippedUnchanged}、归档防复活 ${report.skippedArchived}、水位线跳过 ${report.skippedWatermark ?? 0}`,
        });
      }
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `桥接失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleWatermarkReset = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetchJson<{ cleared: number }>("/api/ccswitch/watermark-reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      });
      loadBridge();
      setNotice({
        kind: "ok",
        text: `已清空 ${res.cleared} 条 sidecar 水位线账本（cc-switch.db 数据保持不变）`,
      });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `重置账本失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleBridgeReset = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetchJson<{ removed: number }>("/api/ccswitch/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirm: true,
          dbPath: bridgeDbPath.trim() || undefined,
        }),
      });
      loadBridge();
      setNotice({
        kind: "ok",
        text: `已清理 ${res.removed} 条 dora_bridge 记录并重置 sidecar 账本（未触及 CC Switch 原生与 remote_sync 数据）`,
      });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `重置失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const inputClass =
    "h-8 rounded-md border border-border/80 bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary disabled:opacity-50";

  return (
    <div className="space-y-5">
      {notice ? (
        <div
          role={notice.kind === "error" ? "alert" : "status"}
          className={`flex items-center justify-between gap-2 rounded-lg border px-4 py-2.5 text-xs ${
            notice.kind === "error"
              ? "border-destructive/40 bg-destructive/10 text-destructive"
              : "border-success/40 bg-success/10 text-success"
          }`}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setNotice(null)}
            className="shrink-0 opacity-75 hover:opacity-100"
          >
            <IconClose size={12} />
          </button>
        </div>
      ) : null}

      {/* Kimi config.toml editor */}
      <section className="space-y-4 rounded-lg border border-border bg-card p-5 text-xs shadow-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Kimi Code <code className="font-mono text-sm">config.toml</code> 代管
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              通过 <code className="font-mono">toml_edit</code> 保留原文件注释、钩子与权限，仅编辑{" "}
              <code className="font-mono">[providers.*]</code>、<code className="font-mono">[models.*]</code>、
              <code className="font-mono">default_model</code> 与 <code className="font-mono">[secondary_model]</code>；密钥永不回显明文
            </p>
          </div>
          <span className="truncate font-mono text-[10px] text-muted-foreground">
            {kimi?.configPath ?? "~/.kimi/config.toml"}
          </span>
        </div>

        <div className="grid gap-2.5 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">默认模型别名 (default_model)</span>
            <input
              type="text"
              disabled={readOnly || busy}
              value={defaultModel}
              onChange={(e) => setDefaultModel(e.target.value)}
              className={inputClass}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">次选模型 ([secondary_model].model)</span>
            <input
              type="text"
              disabled={readOnly || busy}
              value={secondaryModel}
              onChange={(e) => setSecondaryModel(e.target.value)}
              className={inputClass}
            />
          </label>
        </div>
        <button
          type="button"
          disabled={readOnly || busy}
          onClick={handleSaveDefaults}
          className="h-8 rounded-md border border-border bg-card px-3 text-foreground hover:bg-secondary disabled:opacity-45"
        >
          保存默认模型
        </button>

        <div className="border-t border-border/60 pt-3">
          <div className="mb-2 font-medium text-foreground">
            Providers（{kimi?.providers.length ?? 0}）
          </div>
          <div className="grid gap-2 sm:grid-cols-4">
            <input
              type="text"
              aria-label="Provider ID"
              disabled={readOnly || busy}
              value={provId}
              onChange={(e) => setProvId(e.target.value)}
              placeholder="Provider ID (如 moon)"
              className={inputClass}
            />
            <SingleSelect
              ariaLabel="Provider 类型"
              disabled={readOnly || busy}
              value={provType}
              onChange={setProvType}
              className="h-8 w-full bg-background hover:bg-secondary/40"
              menuClassName="w-full"
              options={(
                kimi?.providerTypes ?? [
                  "kimi",
                  "anthropic",
                  "openai",
                  "openai_responses",
                  "google-genai",
                  "vertexai",
                ]
              ).map((t) => ({ value: t, label: t }))}
            />
            <input
              type="text"
              aria-label="Base URL"
              disabled={readOnly || busy}
              value={provUrl}
              onChange={(e) => setProvUrl(e.target.value)}
              placeholder="Base URL"
              className={inputClass}
            />
            <input
              type="password"
              aria-label="API Key"
              disabled={readOnly || busy || provClearKey}
              value={provKey}
              onChange={(e) => setProvKey(e.target.value)}
              placeholder="API Key（留空保留旧值）"
              className={inputClass}
            />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={readOnly || busy || !provId.trim()}
              onClick={handleSaveProvider}
              className="h-8 rounded-md bg-primary px-3 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
            >
              备份并保存 Provider
            </button>
            <label className="inline-flex items-center gap-2 text-[11px] text-muted-foreground">
              <Switch
                checked={provClearKey}
                disabled={readOnly || busy}
                onCheckedChange={(on) => {
                  setProvClearKey(on);
                  if (on) setProvKey("");
                }}
                aria-label="保存时清除 API Key"
              />
              <span>保存时清除该 Provider 的 API Key</span>
            </label>
          </div>

          {(kimi?.providers.length ?? 0) > 0 ? (
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {kimi?.providers.map((p) => (
                <div
                  key={p.id}
                  className="rounded-md border border-border/60 bg-secondary/25 px-3 py-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">{p.id}</span>
                    <div className="flex items-center gap-1.5">
                      <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {p.providerType}
                      </span>
                      {!readOnly ? (
                        <>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setProvId(p.id);
                              setProvType(p.providerType);
                              setProvUrl(p.baseUrl || "");
                              setProvKey("");
                              setProvClearKey(false);
                            }}
                            className="rounded border border-border px-1.5 py-0.5 text-[10px] text-foreground hover:bg-secondary disabled:opacity-45"
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              setConfirmAction({
                                title: `确认删除 Provider「${p.id}」？`,
                                desc: "将从 config.toml 移除该 Provider 配置（写入前会自动备份原文件）。",
                                confirmLabel: "确认删除",
                                run: () => handleDeleteProvider(p.id),
                              })
                            }
                            className="rounded border border-destructive/40 px-1.5 py-0.5 text-[10px] text-destructive hover:bg-destructive/15 disabled:opacity-45"
                          >
                            删除
                          </button>
                        </>
                      ) : null}
                    </div>
                  </div>
                  <div className="mt-1 truncate font-mono text-[10px] text-muted-foreground">
                    {p.baseUrl || "默认端点"} · {p.hasApiKey ? "已存 api_key" : "未存 api_key"}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </div>

        {/* Kimi Models CRUD */}
        <div className="border-t border-border/60 pt-3">
          <div className="mb-2 font-medium text-foreground">
            模型别名 <code className="font-mono">[models.*]</code>（{kimi?.models.length ?? 0}）
          </div>
          <datalist id="kimi-provider-ids">
            {(kimi?.providers ?? []).map((p) => (
              <option key={p.id} value={p.id} />
            ))}
          </datalist>
          <div className="grid gap-2 sm:grid-cols-4">
            <input
              type="text"
              aria-label="Kimi 模型别名"
              disabled={readOnly || busy}
              value={modelAlias}
              onChange={(e) => setModelAlias(e.target.value)}
              placeholder="别名 (如 kimi-k2)"
              className={inputClass}
            />
            <input
              type="text"
              aria-label="关联 Provider ID"
              list="kimi-provider-ids"
              disabled={readOnly || busy}
              value={modelProvider}
              onChange={(e) => setModelProvider(e.target.value)}
              placeholder="Provider ID"
              className={inputClass}
            />
            <input
              type="text"
              aria-label="上游模型名"
              disabled={readOnly || busy}
              value={modelName}
              onChange={(e) => setModelName(e.target.value)}
              placeholder="上游模型名"
              className={inputClass}
            />
            <input
              type="number"
              aria-label="最大上下文大小"
              min={0}
              disabled={readOnly || busy}
              value={modelCtx}
              onChange={(e) => setModelCtx(e.target.value)}
              placeholder="最大上下文 (可选)"
              className={inputClass}
            />
          </div>
          <button
            type="button"
            disabled={readOnly || busy || !modelAlias.trim() || !modelProvider.trim() || !modelName.trim()}
            onClick={() => void handleSaveModel()}
            className="mt-2 h-8 rounded-md border border-border bg-card px-3 text-foreground hover:bg-secondary disabled:opacity-45"
          >
            保存模型别名
          </button>
          {(kimi?.models.length ?? 0) > 0 ? (
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {kimi?.models.map((m) => (
                <div
                  key={m.alias}
                  className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-secondary/25 px-3 py-2"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-foreground">{m.alias}</div>
                    <div className="truncate font-mono text-[10px] text-muted-foreground">
                      {m.provider || "—"} / {m.model || "—"}
                      {m.maxContextSize ? ` · ${m.maxContextSize}` : ""}
                    </div>
                  </div>
                  {!readOnly ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setModelAlias(m.alias);
                          setModelProvider(m.provider || "");
                          setModelName(m.model || "");
                          setModelCtx(m.maxContextSize ? String(m.maxContextSize) : "");
                        }}
                        className="rounded border border-border px-1.5 py-0.5 text-[10px] text-foreground hover:bg-secondary disabled:opacity-45"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          setConfirmAction({
                            title: `确认删除模型别名「${m.alias}」？`,
                            desc: "将从 config.toml 中移除该模型条目（写入前会自动备份原文件）。",
                            confirmLabel: "确认删除",
                            run: () => handleDeleteModel(m.alias),
                          })
                        }
                        className="rounded border border-destructive/40 px-1.5 py-0.5 text-[10px] text-destructive hover:bg-destructive/15 disabled:opacity-45"
                      >
                        删除
                      </button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>

        {/* models.dev catalog */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3">
          <div>
            <div className="font-medium text-foreground">
              models.dev 目录（当前来源：{catalog?.source ?? "builtin"} · {catalog?.providerCount ?? 0} 个提供商）
            </div>
            <p className="t-caption">
              独立于内置价目表；刷新时经过超时、大小上限与字段白名单过滤，损坏缓存自动回退
            </p>
          </div>
          <button
            type="button"
            disabled={readOnly || busy}
            onClick={handleRefreshCatalog}
            className="h-8 rounded-md border border-border bg-card px-3 text-foreground hover:bg-secondary disabled:opacity-45"
          >
            刷新 models.dev 目录
          </button>
        </div>
      </section>

      {/* CC Switch Bridge */}
      <section className="space-y-4 rounded-lg border border-border bg-card p-5 text-xs shadow-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              CC Switch 幂等桥接（<code className="font-mono text-sm">dora_bridge</code>）
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              使用独立 sidecar 账本防重复写入与 30 天归档复活，与{" "}
              <code className="font-mono">ccs-ssh-sync</code>（<code className="font-mono">remote_sync</code>）自动冲突保护
            </p>
          </div>
          <span
            className={`rounded px-2 py-0.5 text-[11px] font-medium ${
              bridge?.dbExists ? "bg-success/15 text-success" : "bg-secondary text-muted-foreground"
            }`}
          >
            {bridge?.dbExists ? "已检测到 cc-switch.db" : "未检测到 cc-switch.db"}
          </span>
        </div>

        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground num">
          <span>数据库：{bridge?.dbPath ?? "~/.cc-switch/cc-switch.db"}</span>
          <span>dora_bridge 行：{bridge?.doraBridgeRows ?? 0}</span>
          <span>remote_sync 行：{bridge?.remoteSyncRows ?? 0}</span>
          <span>sidecar 账本：{bridge?.ledgerRows ?? 0}</span>
        </div>

        {bridge?.watermarks && Object.keys(bridge.watermarks).length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <span className="font-medium text-foreground">remote_sync 水位线：</span>
            {Object.entries(bridge.watermarks).map(([tool, ts]) => (
              <span key={tool} className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px]">
                {tool}: {new Date(ts * 1000).toLocaleDateString()}
              </span>
            ))}
          </div>
        ) : null}

        {bridge?.conflictDetected ? (
          <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[11px] text-warning">
            检测到 <code className="font-mono">ccs-ssh-sync</code> 的{" "}
            <code className="font-mono">remote_sync</code> 数据行，默认暂停桥接以防重复计数；开启共存后仍会按工具水位线自动跳过旧记录。
          </div>
        ) : null}

        <div className="grid gap-2.5 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">cc-switch.db 路径（留空自动探测）</span>
            <input
              type="text"
              disabled={readOnly || busy}
              value={bridgeDbPath}
              onChange={(e) => setBridgeDbPath(e.target.value)}
              placeholder="~/.cc-switch/cc-switch.db"
              className={inputClass}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">后台定时间隔（秒，最小 30）</span>
            <input
              type="number"
              min={30}
              max={86400}
              disabled={readOnly || busy}
              value={bridgeIntervalSec}
              onChange={(e) => setBridgeIntervalSec(e.target.value)}
              className={inputClass}
            />
          </label>
        </div>

        <div className="space-y-3 rounded-md border border-border/60 bg-secondary/20 p-3.5">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-xs font-medium text-foreground">启用后台定时桥接</div>
              <div className="text-[11px] text-muted-foreground">
                按设定间隔自动将同步对端用量幂等写入 cc-switch.db
              </div>
            </div>
            <Switch
              disabled={readOnly || busy}
              checked={bridgeEnabled}
              onCheckedChange={setBridgeEnabled}
              aria-label="启用后台定时桥接"
            />
          </div>
          <div className="flex items-center justify-between gap-4 border-t border-border/50 pt-3">
            <div>
              <div className="text-xs font-medium text-foreground">同时桥接本机记录</div>
              <div className="text-[11px] text-muted-foreground">
                默认仅桥接同步对端，避免与 CC Switch 本机代理重复统计
              </div>
            </div>
            <Switch
              disabled={readOnly || busy}
              checked={includeLocal}
              onCheckedChange={setIncludeLocal}
              aria-label="同时桥接本机记录"
            />
          </div>
          <div className="flex items-center justify-between gap-4 border-t border-border/50 pt-3">
            <div>
              <div className="text-xs font-medium text-foreground">允许与 ccs-ssh-sync 按水位线共存</div>
              <div className="text-[11px] text-muted-foreground">
                开启后仍会自动跳过早于各工具 remote_sync 水位线的旧记录
              </div>
            </div>
            <Switch
              disabled={readOnly || busy}
              checked={allowCoexist}
              onCheckedChange={setAllowCoexist}
              aria-label="允许与 ccs-ssh-sync 共存"
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={readOnly || busy}
            onClick={handleSaveBridgeSettings}
            className="h-8 rounded-md border border-border bg-card px-3 text-foreground hover:bg-secondary disabled:opacity-45"
          >
            保存桥接设置
          </button>
          <button
            type="button"
            disabled={readOnly || busy || !bridge?.dbExists}
            onClick={handleBridgeSync}
            className="h-8 rounded-md bg-primary px-3 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
          >
            立即执行桥接同步
          </button>
          <button
            type="button"
            disabled={readOnly || busy}
            onClick={() =>
              setConfirmAction({
                title: "确认重置 sidecar 水位线账本？",
                desc: "将清空本地 sidecar 水位线记录（不修改 cc-switch.db 中的已有数据），下次桥接将重新比对。",
                confirmLabel: "确认重置",
                run: handleWatermarkReset,
              })
            }
            className="h-8 rounded-md border border-border bg-card px-3 text-foreground hover:bg-secondary disabled:opacity-45"
          >
            仅重置 sidecar 账本
          </button>
          <button
            type="button"
            disabled={readOnly || busy}
            onClick={() =>
              setConfirmAction({
                title: "确认清理 dora_bridge 并重置账本？",
                desc: "将从 cc-switch.db 中删除所有 data_source='dora_bridge' 桥接记录并清空 sidecar 账本（不会触及 CC Switch 原生与 remote_sync 数据）。",
                confirmLabel: "确认清理",
                run: handleBridgeReset,
              })
            }
            className="h-8 rounded-md border border-destructive/40 bg-destructive/10 px-3 text-destructive hover:bg-destructive/20 disabled:opacity-45"
          >
            清理 dora_bridge 并重置账本
          </button>
        </div>
      </section>

      {confirmAction ? (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => (!busy ? setConfirmAction(null) : undefined)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <h3 className="text-sm font-semibold text-foreground">{confirmAction.title}</h3>
            <p className="mt-2 leading-relaxed text-muted-foreground">{confirmAction.desc}</p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmAction(null)}
                className="h-8 rounded-md border border-border bg-card px-3 text-foreground hover:bg-secondary disabled:opacity-45"
              >
                取消
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  const fn = confirmAction.run;
                  setConfirmAction(null);
                  void fn();
                }}
                className="h-8 rounded-md bg-destructive px-3 font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-45"
              >
                {confirmAction.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
