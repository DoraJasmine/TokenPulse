import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { fmtFullTime } from "../lib/format";
import type { ComponentPropsWithoutRef } from "react";
import { fetchJson, WAKE_EVENT } from "../lib/api";
import { AnimatedCollapse } from "./AnimatedCollapse";
import { Button } from "./Button";
import { EmptyState } from "./EmptyState";
import { Input } from "./Input";
import { MiddleTruncate } from "./MiddleTruncate";
import { SegmentedTabs } from "./SegmentedControl";
import { Switch } from "./Switch";
import { DelayedFallback } from "../hooks/useDelayedFlag";

const RemoteNodePanel = lazy(() =>
  import("./RemoteNodePanel").then((m) => ({ default: m.RemoteNodePanel })),
);

interface Privacy {
  preset: string;
  shareUsage: boolean;
  shareRequestDetails: boolean;
  workspaceMode: string;
  shareToolPaths: boolean;
  shareQuotas: boolean;
  shareConfigManifest: boolean;
  advertiseSessionNode: boolean;
}

type NullableFields<T> = { [K in keyof T]: T[K] | null };

interface SavedSettings {
  enabled: boolean | null;
  backend: string | null;
  deviceName: string | null;
  syncIntervalSec: number | null;
  hasWorkspaceSecret: boolean | null;
  privacy: NullableFields<Privacy> | null;
  local: { path: string | null } | null;
  webdav: { url: string | null; username: string | null; hasPassword: boolean | null } | null;
  ssh: { host: string | null; port: number | null; user: string | null; remotePath: string | null; identityFile: string | null } | null;
}

interface SyncStatus {
  settings: SavedSettings | null;
  running: boolean | null;
  stage?: string | null;
  lastAttemptAt?: string | null;
  lastSync?: string | null;
  error?: string | null;
  peers: { id: string; label: string | null; generatedAt?: string | null }[] | null;
  manifestSync?: { lastSync?: string | null; error?: string | null; count?: number } | null;
}

interface SyncDraft {
  enabled: boolean;
  backend: string;
  deviceName: string;
  syncIntervalSec: string;
  privacy: Privacy;
  local: { path: string };
  webdav: { url: string; username: string; password: string; clearPassword: boolean };
  ssh: { host: string; port: string; user: string; remotePath: string; identityFile: string };
  workspaceSecret: string;
  clearWorkspaceSecret: boolean;
}

const PRIVACY_SWITCHES = [
  ["shareUsage", "共享每日用量汇总"],
  ["shareRequestDetails", "共享单次请求明细"],
  ["shareToolPaths", "共享工具安装路径"],
  ["shareQuotas", "共享额度快照与测算用量"],
  ["shareConfigManifest", "共享 MCP / Skills 脱敏清单（独立文件，不含秘密）"],
  ["advertiseSessionNode", "在脱敏清单中广播只读会话节点地址（不含令牌）"],
] as const;

function privacyPreset(preset: "standard" | "strict"): Privacy {
  const standard = preset === "standard";
  return {
    preset,
    shareUsage: true,
    shareRequestDetails: standard,
    workspaceMode: standard ? "auto" : "hashed",
    shareToolPaths: standard,
    shareQuotas: standard,
    shareConfigManifest: false,
    advertiseSessionNode: false,
  };
}

function toDraft(settings: SavedSettings): SyncDraft {
  const { privacy, local, webdav, ssh } = settings;
  const defaults = privacyPreset(privacy?.preset === "strict" ? "strict" : "standard");
  return {
    enabled: settings.enabled ?? false,
    backend: settings.backend ?? "local",
    deviceName: settings.deviceName ?? "",
    syncIntervalSec: String(settings.syncIntervalSec ?? 300),
    privacy: {
      ...defaults,
      preset: privacy?.preset ?? defaults.preset,
      shareUsage: privacy?.shareUsage ?? defaults.shareUsage,
      shareRequestDetails: privacy?.shareRequestDetails ?? defaults.shareRequestDetails,
      workspaceMode: privacy?.workspaceMode ?? defaults.workspaceMode,
      shareToolPaths: privacy?.shareToolPaths ?? defaults.shareToolPaths,
      shareQuotas: privacy?.shareQuotas ?? defaults.shareQuotas,
      shareConfigManifest: privacy?.shareConfigManifest ?? defaults.shareConfigManifest,
      advertiseSessionNode: privacy?.advertiseSessionNode ?? defaults.advertiseSessionNode,
    },
    local: { path: local?.path ?? "" },
    webdav: { url: webdav?.url ?? "", username: webdav?.username ?? "", password: "", clearPassword: false },
    ssh: {
      host: ssh?.host ?? "",
      port: String(ssh?.port ?? 22),
      user: ssh?.user ?? "",
      remotePath: ssh?.remotePath ?? "~/ai-usage-monitor",
      identityFile: ssh?.identityFile ?? "",
    },
    workspaceSecret: "",
    clearWorkspaceSecret: false,
  };
}

const ERROR_LABELS: Readonly<Record<string, string>> = {
  duplicate_device_name: "共享目录中已有同名设备。请更改本机设备名称后重试。",
  invalid_device_name: "设备名称无效。请使用不同于其他设备的名称。",
  invalid_backend: "请选择有效的同步后端。",
  sync_disabled: "请启用多设备同步并保存设置后重试。",
  already_running: "同步已经在运行。",
  sync_already_running: "同步已经在运行。",
  sync_busy: "已有同步操作正在进行，请稍后重试。",
  sync_connection_failed: "无法连接共享存储。请检查地址、目录、凭据与访问权限。",
  invalid_sync_settings: "同步设置无效，请检查设备名称、同步间隔与存储后端配置。",
  sync_storage_failed: "无法读取或写入同步存储。请检查目录是否存在以及读写权限。",
  cancelled: "同步已取消。",
  sync_cancelled: "同步已取消。",
  read_only: "当前为只读模式，无法修改同步设置。",
  forbidden: "当前连接无权执行同步操作。",
  "HTTP 401": "同步服务拒绝了认证，请检查凭据。",
  "HTTP 403": "当前连接无权执行同步操作。",
  "HTTP 404": "当前服务未提供此同步接口。",
  "Failed to fetch": "无法连接本机服务，请检查服务是否正在运行。",
};

const STAGE_LABELS: Readonly<Record<string, string>> = {
  queued: "等待同步",
  transferring: "正在上传本机摘要并获取对端摘要",
  saving: "正在保存对端缓存",
  cancelling: "正在取消",
  building: "正在生成本机摘要",
};

function formatError(error: string) {
  return Object.hasOwn(ERROR_LABELS, error) ? ERROR_LABELS[error] : error;
}

function formatTime(value: string | null | undefined) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : fmtFullTime(date.getTime());
}

function SyncInput({ label, ...props }: ComponentPropsWithoutRef<"input"> & { label: string }) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-xs">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <Input inputSize="lg" className="w-full" spellCheck={false} autoComplete="off" {...props} />
    </label>
  );
}

const WORKSPACE_MODE_DESC: Readonly<Record<string, string>> = {
  auto: "设置工作区口令时自动加密路径，未设置时仅共享目录名。",
  hashed: "仅同步不可逆哈希值，对端无法还原真实路径。",
  none: "不同步任何工作区路径或目录名。",
};

function SyncCheckbox({
  label,
  checked,
  disabled,
  onCheckedChange,
}: {
  label: string;
  checked?: boolean;
  disabled?: boolean;
  onCheckedChange?: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-2 text-xs">
      <span className="text-foreground/90">{label}</span>
      <Switch
        checked={Boolean(checked)}
        disabled={disabled}
        aria-label={label}
        onCheckedChange={(next) => {
          onCheckedChange?.(next);
        }}
      />
    </div>
  );
}

type SyncAction = "save" | "test" | "run" | "cancel";

const ACTIONS = {
  save: { path: "/settings", method: "PUT", label: "保存设置" },
  test: { path: "/test", method: "POST", label: "测试连接" },
  run: { path: "", method: "POST", label: "立即同步" },
  cancel: { path: "/cancel", method: "POST", label: "取消同步" },
} as const;

export function SyncSettingsPanel({
  readOnly,
  onChanged,
  onOutdatedCountChange,
}: {
  readOnly: boolean;
  onChanged: () => void;
  onOutdatedCountChange?: (count: number) => void;
}) {
  const [activeTab, setActiveTab] = useState<"remote" | "sync">("remote");
  const [remotePeerCount, setRemotePeerCount] = useState<number | null>(null);
  const [outdatedRemoteCount, setOutdatedRemoteCount] = useState(0);
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [edited, setEdited] = useState<SyncDraft | null>(null);
  const [busy, setBusy] = useState<SyncAction | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [sshKeyPanelOpen, setSshKeyPanelOpen] = useState(false);
  const [sshKeyPassword, setSshKeyPassword] = useState("");
  const [showSshKeyPassword, setShowSshKeyPassword] = useState(false);
  const [sshKeyBusy, setSshKeyBusy] = useState(false);
  const [sshKeyMsg, setSshKeyMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const onChangedRef = useRef(onChanged);
  const lastResult = useRef<string | null>(null);

  useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);

  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let needsReloadOnVisible = false;
    async function loadSyncStatus() {
      try {
        const result = await fetchJson<SyncStatus>("/api/sync", { signal: controller.signal });
        if (controller.signal.aborted) return;
        setStatus(result);
        setLoadError(null);
        const signature = JSON.stringify([
          result.lastSync,
          (result.peers ?? []).map((peer) => JSON.stringify([peer.id, peer.label, peer.generatedAt])).sort(),
        ]);
        const previous = lastResult.current;
        lastResult.current = signature;
        if (previous !== null && previous !== signature) onChangedRef.current();
        window.clearTimeout(timer);
        if (result.running) {
          if (document.hidden) {
            needsReloadOnVisible = true;
          } else {
            needsReloadOnVisible = false;
            timer = window.setTimeout(() => {
              if (document.hidden) {
                needsReloadOnVisible = true;
              } else {
                void loadSyncStatus();
              }
            }, 15_000);
          }
        } else {
          needsReloadOnVisible = false;
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setLoadError(error instanceof Error ? formatError(error.message) : "未知错误");
          // A transient failure must not stop polling for good: retry on the next visible tick.
          window.clearTimeout(timer);
          if (document.hidden) {
            needsReloadOnVisible = true;
          } else {
            timer = window.setTimeout(() => {
              if (document.hidden) {
                needsReloadOnVisible = true;
              } else {
                void loadSyncStatus();
              }
            }, 15_000);
          }
        }
      }
    }
    const onSse = (event: Event) => {
      const detail = (event as CustomEvent<{ type?: string; data?: { stage?: string | null } }>)
        .detail;
      if (detail?.type === "sync-updated") {
        void loadSyncStatus();
      } else if (detail?.type === "sync-progress") {
        const stage = detail.data?.stage ?? null;
        const active = Boolean(stage && stage !== "idle");
        setStatus((prev) =>
          prev
            ? {
                ...prev,
                running: active,
                stage: active ? stage : null,
              }
            : prev,
        );
        if (!active) {
          void loadSyncStatus();
        }
      }
    };
    const onWake = () => {
      void loadSyncStatus();
    };
    const onVisibilityChange = () => {
      if (!document.hidden && needsReloadOnVisible) {
        needsReloadOnVisible = false;
        window.clearTimeout(timer);
        void loadSyncStatus();
      }
    };
    void loadSyncStatus();
    window.addEventListener("dm:sse", onSse);
    window.addEventListener(WAKE_EVENT, onWake);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener("dm:sse", onSse);
      window.removeEventListener(WAKE_EVENT, onWake);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [busy]);

  const saved = status?.settings;
  const draft = edited ?? (saved ? toDraft(saved) : null);
  const peers = status?.peers ?? [];
  const locked = readOnly || busy !== null || sshKeyBusy;

  function clearSecrets() {
    setSshKeyPassword("");
    setShowSshKeyPassword(false);
    setEdited((prev) => prev && ({
      ...prev, workspaceSecret: "", webdav: { ...prev.webdav, password: "" },
    }));
  }

  async function installSyncSshKey() {
    if (!draft) return;
    setSshKeyMsg(null);
    const host = draft.ssh.host.trim();
    const port = Number(draft.ssh.port);
    if (!host) {
      setSshKeyMsg({ kind: "error", text: "请先填写 SSH 主机地址。" });
      return;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setSshKeyMsg({ kind: "error", text: "SSH 端口必须为 1 ~ 65535 的整数。" });
      return;
    }
    if (!sshKeyPassword.trim()) {
      setSshKeyMsg({ kind: "error", text: "请输入一次 SSH 登录密码（仅用于写入公钥，绝不保存）。" });
      return;
    }
    const submittedPassword = sshKeyPassword;
    clearSecrets();
    setSshKeyBusy(true);
    try {
      const res = await fetchJson<{
        ok: boolean;
        keyPath: string;
        verifiedPasswordless: boolean;
        message: string;
      }>("/api/ssh/install-key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host,
          port,
          user: draft.ssh.user.trim(),
          password: submittedPassword,
          identityFile: draft.ssh.identityFile.trim(),
        }),
      });
      if (res.keyPath && res.verifiedPasswordless) {
        setEdited((prev) => ({
          ...(prev ?? draft),
          workspaceSecret: "",
          webdav: { ...(prev ?? draft).webdav, password: "" },
          ssh: { ...(prev ?? draft).ssh, identityFile: res.keyPath },
        }));
      }
      setSshKeyMsg({
        kind: res.ok && res.verifiedPasswordless ? "ok" : "error",
        text: res.message,
      });
    } catch (error) {
      setSshKeyMsg({
        kind: "error",
        text: error instanceof Error ? formatError(error.message) : "自动配置免密密钥失败",
      });
    } finally {
      setSshKeyBusy(false);
    }
  }

  const change = (patch: Partial<SyncDraft>) => {
    if (!draft || locked) return;
    setEdited({ ...draft, ...patch });
    if (patch.backend && patch.backend !== draft.backend) {
      clearSecrets();
      setSshKeyPanelOpen(false);
    }
    setFeedback(null);
  };

  const changePrivacy = (patch: Partial<Privacy>) => {
    if (draft) change({ privacy: { ...draft.privacy, ...patch, preset: "custom" } });
  };

  async function runAction(action: SyncAction, payload?: object) {
    if (locked) return;
    const { path, method, label } = ACTIONS[action];
    if (action === "save") clearSecrets();
    setBusy(action);
    setFeedback(null);
    try {
      const result = await fetchJson<{ ok?: boolean; error?: string | null } | null>(`/api/sync${path}`, {
        method,
        ...(payload ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) } : {}),
      });
      if (result?.ok === false) throw new Error(result.error || "服务器未能完成操作。");
      if (action === "save") {
        setEdited(null);
        onChangedRef.current();
      }
      const message = {
        save: "同步设置已保存。",
        test: "已保存的同步连接测试通过。",
        run: "已请求立即同步，请查看同步状态。",
        cancel: "已请求取消同步，请查看同步状态。",
      }[action];
      setFeedback({ kind: "ok", text: message });
    } catch (error) {
      setFeedback({ kind: "error", text: `${label}失败：${error instanceof Error ? formatError(error.message) : "未知错误"}` });
    } finally {
      setBusy(null);
    }
  }

  function save() {
    if (!draft || !edited) return;
    const { syncIntervalSec, ssh, ...settings } = draft;
    const interval = Number(syncIntervalSec);
    const port = Number(ssh.port);
    if (!Number.isSafeInteger(interval) || interval < 60) {
      setFeedback({ kind: "error", text: "同步间隔必须是至少 60 秒的整数。" });
      return;
    }
    if (draft.backend === "ssh" && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      setFeedback({ kind: "error", text: "SSH 端口必须是 1 至 65535 的整数。" });
      return;
    }
    const webdavUrl = settings.webdav.url.trim();
    if (draft.backend === "webdav" && (draft.enabled || webdavUrl) &&
        (!/^https?:\/\/[^\s/\\?#]+(?:[/?#][^\s\\]*)?$/i.test(webdavUrl) || !URL.canParse(webdavUrl))) {
      setFeedback({ kind: "error", text: "请填写有效的 WebDAV 地址（http:// 或 https://）。" });
      return;
    }
    if (draft.enabled) {
      if (!settings.deviceName.trim()) {
        setFeedback({ kind: "error", text: "启用同步时必须填写设备名称。" });
        return;
      }
      if (draft.backend === "local" && !settings.local.path.trim()) {
        setFeedback({ kind: "error", text: "请填写本地或挂载共享目录路径。" });
        return;
      }
      if (draft.backend === "ssh" && (!ssh.host.trim() || !ssh.user.trim())) {
        setFeedback({ kind: "error", text: "请填写 SSH 主机与用户名。" });
        return;
      }
    }
    void runAction("save", {
      ...settings,
      syncIntervalSec: interval,
      ssh: { ...ssh, port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 22 },
      workspaceSecret: settings.clearWorkspaceSecret ? undefined : settings.workspaceSecret || undefined,
      webdav: {
        ...settings.webdav,
        url: webdavUrl,
        password: settings.webdav.clearPassword ? undefined : settings.webdav.password || undefined,
      },
    });
  }

  return (
    <div className="space-y-4">
      <SegmentedTabs<"remote" | "sync">
        ariaLabel="多设备与远程"
        value={activeTab}
        onChange={(next) => {
          if (next === "remote") {
            clearSecrets();
            setSshKeyPanelOpen(false);
          }
          setActiveTab(next);
        }}
        options={[
          {
            value: "remote",
            label: (
              <>
                远程设备直连
                {remotePeerCount !== null ? (
                  <span className="num text-[11px] text-muted-foreground">{remotePeerCount}</span>
                ) : null}
                {outdatedRemoteCount > 0 ? (
                  <span className="num rounded bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning">
                    {outdatedRemoteCount} 待更新
                  </span>
                ) : null}
              </>
            ),
          },
          {
            value: "sync",
            label: (
              <>
                用量摘要同步
                <span className={`text-[11px] ${saved?.enabled ? "text-success" : "text-muted-foreground"}`}>
                  {saved?.enabled ? "已启用" : "未启用"}
                </span>
              </>
            ),
          },
        ]}
      />

      {activeTab === "remote" ? (
        <Suspense fallback={<DelayedFallback />}>
          <RemoteNodePanel
            readOnly={readOnly}
            deviceName={saved?.deviceName || draft?.deviceName}
            onPeersCountChange={setRemotePeerCount}
            onOutdatedCountChange={(cnt) => {
              setOutdatedRemoteCount(cnt);
              onOutdatedCountChange?.(cnt);
            }}
            onChanged={onChanged}
          />
        </Suspense>
      ) : null}

      {activeTab === "sync" ? (
    <section className="tp-well space-y-4 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="t-set-group">多设备同步</h2>
          <p className="t-set-desc mt-0.5">将用量摘要同步到共享存储，不上传会话正文；下方开关与参数需点击「保存同步设置」后生效。</p>
        </div>
        {edited ? (
          <span className="rounded bg-warning/15 px-2 py-0.5 text-[11px] font-medium text-warning">
            有未保存修改
          </span>
        ) : null}
      </div>
      {readOnly && <p className="t-caption">当前连接为只读，只能查看同步状态。</p>}
      {loadError && <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">无法刷新同步状态：{loadError}</p>}
      {!draft && !loadError && <p className="t-caption">正在读取同步设置…</p>}

      {draft && saved && (
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); save(); }}>
          <fieldset disabled={locked} className="space-y-4">
            <div className="border-y border-border/50">
              <SyncCheckbox label="启用多设备同步" checked={draft.enabled} onCheckedChange={(checked) => change({ enabled: checked })} />
            </div>

            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">存储后端</span>
                <div className={locked ? "pointer-events-none opacity-50" : undefined}>
                  <SegmentedTabs<string>
                    ariaLabel="存储后端"
                    value={draft.backend}
                    onChange={(next) => change({ backend: next })}
                    options={[
                      { value: "local", label: "本地 / 挂载目录" },
                      { value: "webdav", label: "WebDAV" },
                      { value: "ssh", label: "SSH / SCP" },
                    ]}
                  />
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <SyncInput label="设备名称" placeholder="每台设备须唯一" value={draft.deviceName} onChange={(e) => change({ deviceName: e.target.value })} />
                <SyncInput label="自动同步间隔（秒）" type="number" min={60} step={1} required value={draft.syncIntervalSec} onChange={(e) => change({ syncIntervalSec: e.target.value })} />
              </div>
            </div>
            {draft.backend === "local" && (
              <SyncInput label="共享目录路径" value={draft.local.path} onChange={(e) => change({ local: { path: e.target.value } })} />
            )}
            {draft.backend === "webdav" && (
              <div className="grid gap-3 sm:grid-cols-2">
                <SyncInput label="WebDAV 地址" placeholder="https://example.com/dav/" value={draft.webdav.url} onChange={(e) => change({ webdav: { ...draft.webdav, url: e.target.value } })} />
                <SyncInput label="用户名" autoComplete="off" value={draft.webdav.username} onChange={(e) => change({ webdav: { ...draft.webdav, username: e.target.value } })} />
                <SyncInput label="WebDAV 密码" type="password" placeholder={saved.webdav?.hasPassword ? "已设置，留空保留" : "未设置"} disabled={draft.webdav.clearPassword} value={draft.webdav.password} onChange={(e) => change({ webdav: { ...draft.webdav, password: e.target.value } })} />
                {saved.webdav?.hasPassword && <SyncCheckbox label="保存时清除 WebDAV 密码" checked={draft.webdav.clearPassword} onCheckedChange={(checked) => change({ webdav: { ...draft.webdav, password: "", clearPassword: checked } })} />}
              </div>
            )}
            {draft.backend === "ssh" && (
              <div className="space-y-3">
                <div className="border-t border-border/45 pt-3 text-[11px] leading-relaxed text-muted-foreground">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      后台定时同步使用免密密钥（支持通过密码自动配置）
                    </span>
                    <Button
                      variant="surface"
                      disabled={locked}
                      aria-expanded={sshKeyPanelOpen}
                      onClick={() => {
                        setSshKeyPassword("");
                        setShowSshKeyPassword(false);
                        setSshKeyPanelOpen((v) => !v);
                        setSshKeyMsg(null);
                      }}
                      active={sshKeyPanelOpen}
                    >
                      {sshKeyPanelOpen ? "收起密码配密钥" : "通过密码配置免密密钥"}
                    </Button>
                  </div>
                  <p className="mt-1">
                    定时同步以非交互模式（<code className="font-mono">BatchMode=yes</code>）运行。输入一次 SSH 密码即可自动写入本机 <code className="font-mono">id_ed25519</code> 公钥并验证免密，密码绝不保存。
                  </p>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <SyncInput label="SSH 主机" placeholder="例如：192.168.1.10 或 my-server" value={draft.ssh.host} onChange={(e) => change({ ssh: { ...draft.ssh, host: e.target.value } })} />
                  <SyncInput label="SSH 端口" type="number" min={1} max={65535} step={1} required value={draft.ssh.port} onChange={(e) => change({ ssh: { ...draft.ssh, port: e.target.value } })} />
                  <SyncInput label="SSH 用户名" placeholder="例如：ubuntu / root" value={draft.ssh.user} onChange={(e) => change({ ssh: { ...draft.ssh, user: e.target.value } })} />
                  <SyncInput label="远端目录" value={draft.ssh.remotePath} onChange={(e) => change({ ssh: { ...draft.ssh, remotePath: e.target.value } })} />
                  <div className="flex flex-col gap-1 sm:col-span-2">
                    <SyncInput label="本机私钥文件路径（可选，不带 .pub；留空使用默认密钥）" placeholder="例如：C:\Users\你\.ssh\id_ed25519" value={draft.ssh.identityFile} onChange={(e) => change({ ssh: { ...draft.ssh, identityFile: e.target.value } })} />
                    {/\.pub$/i.test(draft.ssh.identityFile.trim()) ? (
                      <span className="text-[11px] text-warning">
                        检测到 <code className="font-mono">.pub</code> 后缀：SSH 认证需要填写不带 <code className="font-mono">.pub</code> 的私钥文件，连接时将自动尝试使用同名私钥。
                      </span>
                    ) : null}
                  </div>
                </div>

                <AnimatedCollapse open={sshKeyPanelOpen}>
                  <div className="space-y-2.5 border-t border-border/45 pt-3">
                    <div className="text-xs font-medium text-foreground">
                      通过 SSH 密码自动配置免密密钥
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      使用上方主机、端口与用户名登录一次，写入本机公钥至远端 <code className="font-mono">~/.ssh/authorized_keys</code> 并立即验证免密。
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        inputSize="lg"
                        type={showSshKeyPassword ? "text" : "password"}
                        aria-label="SSH 临时密码"
                        spellCheck={false}
                        autoComplete="off"
                        disabled={locked}
                        value={sshKeyPassword}
                        onChange={(e) => setSshKeyPassword(e.target.value)}
                        placeholder="输入一次 SSH 密码（仅本次生效，绝不保存）"
                        className="min-w-[200px] flex-1"
                      />
                      <Button
                        variant="surface"
                        size="lg"
                        disabled={locked}
                        onClick={() => setShowSshKeyPassword((v) => !v)}
                      >
                        {showSshKeyPassword ? "隐藏" : "显示"}
                      </Button>
                      <Button
                        variant="primary"
                        size="lg"
                        type="button"
                        disabled={locked || !draft.ssh.host.trim() || !sshKeyPassword.trim()}
                        title={
                          !draft.ssh.host.trim()
                            ? "请先填写 SSH 主机"
                            : !sshKeyPassword.trim()
                              ? "请输入一次 SSH 临时密码"
                              : undefined
                        }
                        onClick={() => void installSyncSshKey()}
                      >
                        {sshKeyBusy ? "正在配置并验证…" : "自动配置免密密钥"}
                      </Button>
                    </div>
                    {sshKeyMsg ? (
                      <div
                        role={sshKeyMsg.kind === "error" ? "alert" : "status"}
                        className={`rounded border px-2.5 py-1.5 text-[11px] ${
                          sshKeyMsg.kind === "ok"
                            ? "border-success/40 bg-success/10 text-success"
                            : "border-destructive/40 bg-destructive/10 text-destructive"
                        }`}
                      >
                        {sshKeyMsg.text}
                      </div>
                    ) : null}
                  </div>
                </AnimatedCollapse>
              </div>
            )}
            <div className="space-y-3 border-t border-border/45 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="t-label">同步隐私</h3>
                <div className={locked ? "pointer-events-none opacity-50" : undefined}>
                  <SegmentedTabs<string>
                    ariaLabel="隐私预设"
                    value={draft.privacy.preset}
                    onChange={(preset) => {
                      if (preset === "standard" || preset === "strict") {
                        change({ privacy: privacyPreset(preset) });
                      } else {
                        changePrivacy({});
                      }
                    }}
                    options={[
                      { value: "standard", label: "标准同步" },
                      { value: "strict", label: "严格隐私" },
                      { value: "custom", label: "自定义" },
                    ]}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-3">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-foreground">工作区共享方式</div>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {WORKSPACE_MODE_DESC[draft.privacy.workspaceMode] ?? WORKSPACE_MODE_DESC.auto}
                  </p>
                </div>
                <div className={locked ? "pointer-events-none opacity-50" : undefined}>
                  <SegmentedTabs<string>
                    ariaLabel="工作区共享方式"
                    value={draft.privacy.workspaceMode}
                    onChange={(next) => changePrivacy({ workspaceMode: next })}
                    options={[
                      { value: "auto", label: "自动加密" },
                      { value: "hashed", label: "仅哈希" },
                      { value: "none", label: "不共享" },
                    ]}
                  />
                </div>
              </div>

              <div className="divide-y divide-border/45 border-y border-border/50">
                {PRIVACY_SWITCHES.map(([key, label]) => (
                  <SyncCheckbox key={key} label={label} checked={draft.privacy[key]} onCheckedChange={(checked) => changePrivacy({ [key]: checked })} />
                ))}
              </div>

              <div className="grid gap-3 sm:grid-cols-2 sm:items-end">
                <SyncInput label="工作区加密口令（自动模式下各设备须一致）" type="password" placeholder={saved.hasWorkspaceSecret ? "已设置，留空保留" : "未设置"} disabled={draft.clearWorkspaceSecret} value={draft.workspaceSecret} onChange={(e) => change({ workspaceSecret: e.target.value })} />
                {saved.hasWorkspaceSecret ? (
                  <SyncCheckbox label="保存时清除工作区口令" checked={draft.clearWorkspaceSecret} onCheckedChange={(checked) => change({ workspaceSecret: "", clearWorkspaceSecret: checked })} />
                ) : null}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                variant="primary"
                size="lg"
                type="submit"
                disabled={!edited}
                title={!edited ? "当前设置未修改" : undefined}
              >
                {busy === "save" ? "正在保存…" : "保存同步设置"}
              </Button>
              {edited ? (
                <Button
                  variant="ghost"
                  size="lg"
                  disabled={locked}
                  onClick={() => {
                    clearSecrets();
                    setEdited(null);
                    setFeedback(null);
                  }}
                >
                  放弃修改
                </Button>
              ) : null}
            </div>
          </fieldset>
        </form>
      )}

      {status && (
        <div className="space-y-2 border-t border-border/45 pt-3">
          <h3 className="t-label">同步状态</h3>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="surface"
              disabled={locked || !saved || Boolean(status.running)}
              title={
                readOnly
                  ? "只读模式下不可测试"
                  : status.running
                    ? "同步正在进行中"
                    : undefined
              }
              onClick={() => void runAction("test")}
            >
              {busy === "test" ? "正在测试…" : "测试已保存的连接"}
            </Button>
            <Button
              variant="surface"
              disabled={locked || !saved?.enabled || Boolean(status.running)}
              title={
                readOnly
                  ? "只读模式下不可同步"
                  : !saved?.enabled
                    ? "请先启用多设备同步并保存设置"
                    : status.running
                      ? "同步正在进行中"
                      : undefined
              }
              onClick={() => void runAction("run")}
            >
              立即同步
            </Button>
            {status.running ? (
              <Button disabled={locked} onClick={() => void runAction("cancel")}>
                取消同步
              </Button>
            ) : null}
          </div>
          {!saved?.enabled && !readOnly ? (
            <p className="t-caption">开启「启用多设备同步」并保存后即可执行立即同步。</p>
          ) : edited ? (
            <p className="t-caption">测试与立即同步均使用已保存的设置。</p>
          ) : null}
          <div className="flex flex-wrap gap-x-4 gap-y-1 t-caption">
            <span>{status.running ? (status.stage ? STAGE_LABELS[status.stage] ?? "正在同步" : "正在同步") : "当前未运行"}</span>
            <span className="num">最近尝试：{formatTime(status.lastAttemptAt)}</span>
            <span className="num">最近成功：{formatTime(status.lastSync)}</span>
          </div>
          {status.error && <p role="alert" className="break-words text-xs text-destructive">上次用量同步结果：{formatError(status.error)}</p>}
          {status.manifestSync && (status.manifestSync.count || status.manifestSync.error) ? (
            <p role={status.manifestSync.error ? "alert" : undefined} className="num t-caption">
              扩展脱敏清单通道：{status.manifestSync.count ?? 0} 台对端
              {status.manifestSync.lastSync ? ` · 更新于 ${formatTime(status.manifestSync.lastSync)}` : ""}
              {status.manifestSync.error ? ` · 状态：${status.manifestSync.error}` : ""}
            </p>
          ) : null}
          {feedback && (
            <div
              role={feedback.kind === "error" ? "alert" : "status"}
              className={`rounded-md border px-3 py-2 text-xs ${
                feedback.kind === "error"
                  ? "border-destructive/40 bg-destructive/10 text-destructive"
                  : "border-success/40 bg-success/10 text-success"
              }`}
            >
              {feedback.text}
            </div>
          )}
          <h3 className="num t-label">已同步的对端设备（{peers.length}）</h3>
          {peers.length === 0 ? (
            <EmptyState size="row" className="px-0" title="尚未收到其他设备的摘要。" />
          ) : (
            <ul className="divide-y divide-border/45 text-xs">
              {peers.map((peer) => (
                <li key={peer.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
                  <MiddleTruncate
                    text={peer.label || peer.id}
                    maxChars={48}
                    className="min-w-0 text-foreground"
                  />
                  <span className="num text-muted-foreground">摘要时间：{formatTime(peer.generatedAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
      ) : null}
    </div>
  );
}
