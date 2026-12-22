import { useCallback, useEffect, useRef, useState } from "react";
import { fetchJson } from "../lib/api";
import { SingleSelect } from "./FilterDropdown";
import { Switch } from "./Switch";
import {
  IconCheck,
  IconChevronDown,
  IconClose,
  IconDownload,
  IconEdit,
  IconPlus,
  IconRefresh,
  IconTrash,
} from "./Icons";

const REMOTE_ERROR_LABELS: Record<string, string> = {
  remote_bind_failed: "端口绑定失败，请确认端口未被占用且监听地址合法",
  missing_remote_token: "尚未生成配对令牌，请先点击「生成配对令牌」",
  remote_rng_failed: "系统随机数生成器不可用，无法启动远端节点",
  read_only: "当前为只读模式，不允许修改远端节点配置",
  invalid_peer_url: "远程地址无效，请填写有效的 http:// 或 https:// 地址",
  invalid_device_name: "设备名称不能为空",
  provision_already_running: "当前已有正在执行的远程部署任务，请等待完成",
  peer_disabled: "该远程设备已关闭连接，请先打开右侧开关",
  peer_not_configured: "未找到该远程设备配置",
};

function formatRemoteError(code: string | null | undefined): string {
  if (!code) return "";
  return REMOTE_ERROR_LABELS[code] ?? code;
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function decodeBase64Utf8(b64: string): string {
  const binary = atob(b64);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function normalizePeerUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

function parsePairCode(raw: string):
  | { ok: true; device: string; baseUrl: string; token: string }
  | { ok: false; error: string } {
  const trimmed = raw.trim();
  const prefix = trimmed.startsWith("tokenpulse-pair:")
    ? "tokenpulse-pair:"
    : trimmed.startsWith("dora-pair:")
      ? "dora-pair:"
      : null;
  if (!prefix) {
    return {
      ok: false,
      error: "配对码应以 tokenpulse-pair: 或 dora-pair: 开头",
    };
  }
  try {
    const b64 = trimmed.slice(prefix.length).trim();
    const parsed = JSON.parse(decodeBase64Utf8(b64)) as {
      device?: unknown;
      baseUrl?: unknown;
      token?: unknown;
    };
    const device = typeof parsed.device === "string" ? parsed.device.trim() : "";
    const baseUrl = typeof parsed.baseUrl === "string" ? normalizePeerUrl(parsed.baseUrl) : "";
    const token = typeof parsed.token === "string" ? parsed.token.trim() : "";
    if (!device || !baseUrl || !token) {
      return { ok: false, error: "配对码内容不完整（缺少设备名、地址或令牌）" };
    }
    return { ok: true, device, baseUrl, token };
  } catch {
    return { ok: false, error: "配对码解析失败，请确认已完整复制" };
  }
}

interface SshTargetConfig {
  host: string;
  port: number;
  user: string;
  identityFile: string;
  remotePort: number;
}

interface TunnelStatusSnapshot extends SshTargetConfig {
  running: boolean;
  pausedUnreachable?: boolean;
  consecutiveFailures?: number;
  maxRetries?: number;
  localUrl: string | null;
  error: string | null;
}

interface PeerSummarySyncStatus {
  status: "idle" | "ok" | "upgrade_required" | "unreachable" | "error" | "disabled";
  syncedAt: string | null;
  error: string | null;
}

interface RemotePeerInfo {
  visible?: boolean;
  device: string;
  baseUrl: string;
  enabled?: boolean;
  unreachable?: boolean;
  retryCount?: number;
  maxRetries?: number;
  hasToken: boolean;
  mode?: "direct" | "tunnel";
  tunnel?: TunnelStatusSnapshot | null;
  sshTarget?: SshTargetConfig | null;
  wslUpgradeable?: boolean;
  wslDistro?: string | null;
  remoteVersion?: string | null;
  updateAvailable?: boolean;
  summary?: PeerSummarySyncStatus | null;
}

// Module-level batch upgrade runner so multi-device upgrades keep advancing across
// tab/page switches, tolerate single-peer failures, and allow enqueueing extra peers mid-run.
interface BatchUpgradeResult {
  device: string;
  ok: boolean;
  error?: string;
}

const persistedUpgradeBatch: {
  queue: RemotePeerInfo[];
  activeJob: ProvisionJobState | null;
  total: number;
  done: number;
  running: boolean;
  results: BatchUpgradeResult[];
  notice: { kind: "ok" | "error"; text: string } | null;
  dismissedUpdatedAt: string | null;
  listeners: Set<() => void>;
  onPeerSettled: Set<() => void>;
} = {
  queue: [],
  activeJob: null,
  total: 0,
  done: 0,
  running: false,
  results: [],
  notice: null,
  dismissedUpdatedAt: null,
  listeners: new Set(),
  onPeerSettled: new Set(),
};

function notifyUpgradeListeners() {
  for (const fn of persistedUpgradeBatch.listeners) fn();
}

function notifyUpgradePeerSettled() {
  for (const fn of persistedUpgradeBatch.onPeerSettled) fn();
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function startSinglePeerUpgradeRequest(peer: RemotePeerInfo): Promise<ProvisionJobState> {
  const target = peer.sshTarget ?? peer.tunnel;
  const isTunnel = peer.mode === "tunnel" || Boolean(peer.tunnel);
  const endpoint =
    (!target || !target.host.trim()) && peer.wslUpgradeable
      ? "/api/remote-node/upgrade-wsl"
      : "/api/remote-node/provision";
  const body =
    endpoint === "/api/remote-node/upgrade-wsl"
      ? {
          device: peer.device,
          distro: peer.wslDistro || undefined,
        }
      : {
          device: peer.device,
          sshHost: target!.host,
          sshPort: target!.port || 22,
          sshUser: target!.user || "",
          identityFile: target!.identityFile || "",
          sshPassword: null,
          installSshKey: false,
          mode: isTunnel ? "tunnel" : "direct",
          remotePort: target!.remotePort || 3849,
          webPort: 3848,
          directUrl: isTunnel ? "" : peer.baseUrl,
          localPackagePath: "",
          forceReinstall: true,
        };

  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await fetchJson<ProvisionJobState>(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "";
      if (msg.includes("provision_already_running") && attempt < 3) {
        await sleepMs(1200);
        continue;
      }
      throw err;
    }
  }
  throw new Error("provision_already_running");
}

async function drainUpgradeBatchQueue() {
  while (persistedUpgradeBatch.queue.length > 0) {
    const peer = persistedUpgradeBatch.queue.shift()!;
    persistedUpgradeBatch.dismissedUpdatedAt = null;
    notifyUpgradeListeners();

    try {
      const initial = await startSinglePeerUpgradeRequest(peer);
      persistedUpgradeBatch.activeJob = initial;
      notifyUpgradeListeners();

      let latest = initial;
      let failures = 0;
      while (latest.running) {
        await sleepMs(Math.min(650 * 2 ** failures, 10_000));
        if (document.hidden) continue;
        try {
          latest = await fetchJson<ProvisionJobState>("/api/remote-node/provision/status", {
            signal: AbortSignal.timeout(15_000),
          });
          failures = 0;
          persistedUpgradeBatch.activeJob = latest;
          notifyUpgradeListeners();
        } catch {
          failures += 1;
          if (failures >= 6) throw new Error("连续无法读取远端升级状态，请检查连接并确认升级结果。");
        }
      }

      persistedUpgradeBatch.done += 1;
      persistedUpgradeBatch.results.push({
        device: peer.device,
        ok: Boolean(latest.ok),
        error: latest.ok ? undefined : latest.error || "远程更新中止",
      });
      notifyUpgradePeerSettled();
      notifyUpgradeListeners();
    } catch (err: unknown) {
      const errText = err instanceof Error ? formatRemoteError(err.message) : "未知错误";
      persistedUpgradeBatch.done += 1;
      persistedUpgradeBatch.results.push({
        device: peer.device,
        ok: false,
        error: errText,
      });
      persistedUpgradeBatch.activeJob = {
        running: false,
        ok: false,
        device: peer.device,
        mode: peer.wslUpgradeable ? "wsl" : peer.mode || "tunnel",
        steps: [],
        error: errText,
        logs: [],
        updatedAt: new Date().toISOString(),
      };
      notifyUpgradePeerSettled();
      notifyUpgradeListeners();
    }

    if (persistedUpgradeBatch.queue.length > 0) {
      await sleepMs(600);
    }
  }

  persistedUpgradeBatch.running = false;
  const okCount = persistedUpgradeBatch.results.filter((r) => r.ok).length;
  const failed = persistedUpgradeBatch.results.filter((r) => !r.ok);
  const totalCount = persistedUpgradeBatch.results.length;
  if (totalCount > 1) {
    if (failed.length === 0) {
      persistedUpgradeBatch.notice = {
        kind: "ok",
        text: `已批量完成 ${okCount}/${totalCount} 台远程设备服务更新`,
      };
    } else {
      const failedNames = failed.map((f) => f.device).join("、");
      persistedUpgradeBatch.notice = {
        kind: "error",
        text: `批量更新完成：成功 ${okCount} 台，失败 ${failed.length} 台（${failedNames}）`,
      };
    }
  } else if (totalCount === 1 && okCount === 1) {
    persistedUpgradeBatch.notice = {
      kind: "ok",
      text: `远程设备「${persistedUpgradeBatch.results[0]!.device}」服务已成功更新`,
    };
  }
  persistedUpgradeBatch.total = 0;
  persistedUpgradeBatch.done = 0;
  notifyUpgradeListeners();
}

function enqueueRemoteUpgrades(peers: RemotePeerInfo[]): boolean {
  const activeDev = persistedUpgradeBatch.running ? persistedUpgradeBatch.activeJob?.device : null;
  const existing = new Set<string>([
    ...persistedUpgradeBatch.queue.map((p) => p.device),
    ...(activeDev ? [activeDev] : []),
  ]);
  const toAdd = peers.filter((p) => !existing.has(p.device));
  if (toAdd.length === 0) return false;

  persistedUpgradeBatch.notice = null;
  persistedUpgradeBatch.dismissedUpdatedAt = null;
  if (!persistedUpgradeBatch.running) {
    persistedUpgradeBatch.running = true;
    persistedUpgradeBatch.queue = [...toAdd];
    persistedUpgradeBatch.total = toAdd.length;
    persistedUpgradeBatch.done = 0;
    persistedUpgradeBatch.results = [];
    notifyUpgradeListeners();
    void drainUpgradeBatchQueue();
  } else {
    persistedUpgradeBatch.queue = [...persistedUpgradeBatch.queue, ...toAdd];
    persistedUpgradeBatch.total += toAdd.length;
    notifyUpgradeListeners();
  }
  return true;
}

interface RemoteNodeStatus {
  otherDevices?: { device: string; label: string; visible: boolean }[];
  running: boolean;
  enabled: boolean;
  allowRemoteRead: boolean;
  bindHost: string;
  port: number;
  listenAddr: string | null;
  listenUrl: string | null;
  advertiseUrl: string;
  hasToken: boolean;
  error: string | null;
  localVersion?: string;
  outdatedPeerCount?: number;
  remotePollIntervalSec?: number;
  peers: RemotePeerInfo[];
}

const REMOTE_POLL_INTERVAL_OPTIONS = [
  { value: "10", label: "每 10 秒" },
  { value: "15", label: "每 15 秒（默认）" },
  { value: "30", label: "每 30 秒" },
  { value: "60", label: "每 1 分钟" },
  { value: "180", label: "每 3 分钟" },
  { value: "300", label: "每 5 分钟" },
  { value: "600", label: "每 10 分钟" },
];

interface ProvisionStep {
  id: string;
  title: string;
  status: "pending" | "running" | "done" | "skipped" | "error";
  detail: string;
}

interface ProvisionJobState {
  running: boolean;
  ok: boolean | null;
  device: string;
  mode: string;
  steps: ProvisionStep[];
  error: string | null;
  logs: string[];
  updatedAt: string;
}

type ProbeState =
  | { state: "testing" }
  | { state: "ok"; text: string }
  | { state: "error"; text: string };

type ListenMode = "loopback" | "lan" | "custom";
type ComposerMode = "ssh" | "pair" | "manual";

interface SshConfigHostEntry {
  alias: string;
  hostName: string;
  user: string;
  port: number;
  identityFile: string;
  identityEncrypted: boolean;
  hasProxy: boolean;
  source: string;
}

interface SshConfigHostsResponse {
  configPath: string;
  exists: boolean;
  hosts: SshConfigHostEntry[];
}

function inferListenMode(host: string): ListenMode {
  const h = host.trim();
  if (!h || h === "127.0.0.1") return "loopback";
  if (h === "0.0.0.0") return "lan";
  return "custom";
}

function serializePeerKeep(p: RemotePeerInfo) {
  const sshTarget = p.sshTarget ?? p.tunnel ?? null;
  return {
    device: p.device,
    baseUrl: p.baseUrl,
    enabled: p.enabled !== false,
    ...(p.tunnel
      ? {
          sshTunnel: {
            host: p.tunnel.host,
            port: p.tunnel.port,
            user: p.tunnel.user,
            identityFile: p.tunnel.identityFile,
            remotePort: p.tunnel.remotePort,
          },
        }
      : {}),
    ...(sshTarget
      ? {
          sshTarget: {
            host: sshTarget.host,
            port: sshTarget.port,
            user: sshTarget.user,
            identityFile: sshTarget.identityFile,
            remotePort: sshTarget.remotePort,
          },
        }
      : {}),
  };
}

function extractHostFromUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    return parsed.hostname || "";
  } catch {
    return "";
  }
}

export function RemoteNodePanel({
  readOnly,
  deviceName,
  onPeersCountChange,
  onOutdatedCountChange,
  onChanged,
}: {
  readOnly: boolean;
  deviceName?: string;
  onPeersCountChange?: (count: number) => void;
  onOutdatedCountChange?: (count: number) => void;
  onChanged?: () => void;
}) {
  const [status, setStatus] = useState<RemoteNodeStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Local sharing (expose THIS machine to others)
  const [shareEnabled, setShareEnabled] = useState(false);
  const [listenMode, setListenMode] = useState<ListenMode>("loopback");
  const [bindHost, setBindHost] = useState("127.0.0.1");
  const [portInput, setPortInput] = useState("3849");
  const [advertiseUrl, setAdvertiseUrl] = useState("");
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [tokenCopied, setTokenCopied] = useState<"token" | "pair" | null>(null);

  // Shared action state
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // Add / Edit remote peer composer
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerMode, setComposerMode] = useState<ComposerMode>("ssh");
  const [editingDevice, setEditingDevice] = useState<string | null>(null);
  const [pairCodeInput, setPairCodeInput] = useState("");
  const [pairParseError, setPairParseError] = useState<string | null>(null);
  const [pairParsed, setPairParsed] = useState(false);
  const [peerDevice, setPeerDevice] = useState("");
  const [peerUrl, setPeerUrl] = useState("");
  const [peerToken, setPeerToken] = useState("");
  const [showPeerToken, setShowPeerToken] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // SSH one-click provision form state
  const [sshHost, setSshHost] = useState("");
  const [sshPort, setSshPort] = useState("22");
  const [sshUser, setSshUser] = useState("");
  const [sshDevice, setSshDevice] = useState("");
  const [sshAuthType, setSshAuthType] = useState<"key" | "password">("key");
  const [sshIdentityFile, setSshIdentityFile] = useState("");
  const [sshPassword, setSshPassword] = useState("");
  const [showSshPassword, setShowSshPassword] = useState(false);
  const [sshKeyPassphrase, setSshKeyPassphrase] = useState("");
  const [showSshKeyPassphrase, setShowSshKeyPassphrase] = useState(false);
  const [sshInstallKey, setSshInstallKey] = useState(true);
  const [sshNetworkMode, setSshNetworkMode] = useState<"direct" | "tunnel">("direct");
  const [showSshAdvanced, setShowSshAdvanced] = useState(false);
  const [sshRemotePort, setSshRemotePort] = useState("3849");
  const [sshWebPort, setSshWebPort] = useState("3848");
  const [sshDirectUrl, setSshDirectUrl] = useState("");
  const [sshLocalPkg, setSshLocalPkg] = useState("");
  const [sshForceReinstall, setSshForceReinstall] = useState(false);
  const [provisionJob, setProvisionJob] = useState<ProvisionJobState | null>(null);
  const [showProvisionLogs, setShowProvisionLogs] = useState(false);
  const [keySetupBusy, setKeySetupBusy] = useState(false);
  const [keySetupFeedback, setKeySetupFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const sshPasswordInputRef = useRef<HTMLInputElement | null>(null);
  const sshKeyPassphraseInputRef = useRef<HTMLInputElement | null>(null);
  const [sshConfigHosts, setSshConfigHosts] = useState<SshConfigHostEntry[]>([]);
  const [sshConfigPath, setSshConfigPath] = useState("");
  const [sshConfigLoading, setSshConfigLoading] = useState(false);
  const [selectedSshConfigAlias, setSelectedSshConfigAlias] = useState("");

  // Inline upgrade state synced from the module-level batch runner
  const [inlineUpgradeJob, setInlineUpgradeJob] = useState<ProvisionJobState | null>(
    () => persistedUpgradeBatch.activeJob,
  );
  const [showUpgradeLogs, setShowUpgradeLogs] = useState(false);
  const [upgradeBatchTotal, setUpgradeBatchTotal] = useState(() => persistedUpgradeBatch.total);
  const [upgradeBatchDone, setUpgradeBatchDone] = useState(() => persistedUpgradeBatch.done);
  const [upgradeBatchRunning, setUpgradeBatchRunning] = useState(() => persistedUpgradeBatch.running);

  // Per-peer probe, retry, batch upgrade queue & delete confirm
  const [peerProbes, setPeerProbes] = useState<Record<string, ProbeState>>({});
  const [retryingPeers, setRetryingPeers] = useState<Record<string, boolean>>({});
  const [changingDevice, setChangingDevice] = useState(false);
  const [pollIntervalSaving, setPollIntervalSaving] = useState(false);
  const [confirmRemoveDevice, setConfirmRemoveDevice] = useState<string | null>(null);
  const [upgradeQueue, setUpgradeQueue] = useState<RemotePeerInfo[]>(
    () => [...persistedUpgradeBatch.queue],
  );

  useEffect(() => {
    const syncBatch = () => {
      setInlineUpgradeJob(persistedUpgradeBatch.activeJob);
      setUpgradeQueue([...persistedUpgradeBatch.queue]);
      setUpgradeBatchTotal(persistedUpgradeBatch.total);
      setUpgradeBatchDone(persistedUpgradeBatch.done);
      setUpgradeBatchRunning(persistedUpgradeBatch.running);
      if (persistedUpgradeBatch.notice) {
        setNotice(persistedUpgradeBatch.notice);
        persistedUpgradeBatch.notice = null;
      }
    };
    persistedUpgradeBatch.listeners.add(syncBatch);
    syncBatch();
    return () => {
      persistedUpgradeBatch.listeners.delete(syncBatch);
    };
  }, []);

  const syncFromStatus = useCallback(
    (res: RemoteNodeStatus) => {
      setStatus(res);
      setShareEnabled(Boolean(res.enabled && res.allowRemoteRead));
      const host = res.bindHost || "127.0.0.1";
      setBindHost(host);
      setListenMode(inferListenMode(host));
      setPortInput(String(res.port > 0 ? res.port : 3849));
      setAdvertiseUrl(res.advertiseUrl || "");
      onPeersCountChange?.(res.peers.length);
      const outdated =
        typeof res.outdatedPeerCount === "number"
          ? res.outdatedPeerCount
          : res.peers.filter((p) => Boolean(p.updateAvailable)).length;
      onOutdatedCountChange?.(outdated);
    },
    [onPeersCountChange, onOutdatedCountChange],
  );

  const load = useCallback(
    (signal?: AbortSignal, restoreActiveJob = false) => {
      setLoadError(null);
      Promise.all([
        fetchJson<RemoteNodeStatus>("/api/remote-node", { signal }),
        restoreActiveJob
          ? fetchJson<ProvisionJobState>("/api/remote-node/provision/status", { signal }).catch(
              () => null,
            )
          : Promise.resolve(null),
      ])
        .then(([res, activeJob]) => {
          if (signal?.aborted) return;
          syncFromStatus(res);
          if (activeJob && activeJob.device) {
            const matchesExistingPeer = res.peers.some((p) => p.device === activeJob.device);
            const isRecent =
              activeJob.running ||
              (activeJob.updatedAt !== persistedUpgradeBatch.dismissedUpdatedAt &&
                Date.now() - Date.parse(activeJob.updatedAt || "") < 5 * 60 * 1000);
            if (isRecent) {
              if (matchesExistingPeer) {
                setInlineUpgradeJob(activeJob);
              } else if (activeJob.running) {
                setProvisionJob(activeJob);
                setComposerMode("ssh");
                setComposerOpen(true);
              }
            }
          }
        })
        .catch((err: unknown) => {
          if (!signal?.aborted) {
            setLoadError(err instanceof Error ? formatRemoteError(err.message) : "加载远程设备配置失败");
          }
        });
    },
    [syncFromStatus],
  );

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal, true);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    const onSettled = () => {
      load();
      onChanged?.();
    };
    persistedUpgradeBatch.onPeerSettled.add(onSettled);
    return () => {
      persistedUpgradeBatch.onPeerSettled.delete(onSettled);
    };
  }, [load, onChanged]);

  const clearComposerSecrets = useCallback(() => {
    setPairCodeInput("");
    setPairParseError(null);
    setPairParsed(false);
    setPeerToken("");
    setShowPeerToken(false);
    setSshPassword("");
    setShowSshPassword(false);
    setSshKeyPassphrase("");
    setShowSshKeyPassphrase(false);
  }, []);

  const openManualUpgradeComposer = useCallback((peer: RemotePeerInfo) => {
    const isTunnel = peer.mode === "tunnel" || Boolean(peer.tunnel);
    setConfirmRemoveDevice(null);
    setEditingDevice(null);
    setComposerMode("ssh");
    setSshDevice(peer.device);
    setSshAuthType("key");
    clearComposerSecrets();
    setSshNetworkMode(isTunnel ? "tunnel" : "direct");
    setSshForceReinstall(true);
    setFormError(null);
    setKeySetupFeedback(null);
    setShowProvisionLogs(false);
    setComposerOpen(true);
    setSshHost(extractHostFromUrl(peer.baseUrl));
    setSshPort("22");
    setSshUser("");
    setSshIdentityFile("");
    setSshRemotePort("3849");
    setSshDirectUrl(isTunnel ? "" : peer.baseUrl);
    setShowSshAdvanced(!isTunnel);
    setProvisionJob(null);
    setNotice({
      kind: "ok",
      text: `设备「${peer.device}」由手动/配对码添加，请补充 SSH 主机与用户名后点击「开始连接并自动部署」即可升级其远端服务`,
    });
  }, [clearComposerSecrets]);

  // Poll provision status while a new-device deployment job is active
  useEffect(() => {
    if (!provisionJob?.running) return;
    let active = true;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      fetchJson<ProvisionJobState>("/api/remote-node/provision/status")
        .then((next) => {
          if (!active) return;
          setProvisionJob(next);
          if (!next.running) {
            load();
            if (next.ok) {
              onChanged?.();
              setNotice({
                kind: "ok",
                text: `远程设备「${next.device}」已自动安装、启动并完成配对`,
              });
            }
          }
        })
        .catch(() => {
          /* retry next tick */
        });
    }, 650);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [provisionJob?.running, load, onChanged]);

  // If a peer upgrade was already running on the backend before mount (e.g. after full page reload)
  // without our module-level batch runner, poll until it completes.
  useEffect(() => {
    if (!inlineUpgradeJob?.running || upgradeBatchRunning) return;
    let active = true;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      fetchJson<ProvisionJobState>("/api/remote-node/provision/status")
        .then((next) => {
          if (!active) return;
          persistedUpgradeBatch.activeJob = next;
          setInlineUpgradeJob(next);
          if (!next.running) {
            load();
            if (next.ok) {
              onChanged?.();
              setNotice({
                kind: "ok",
                text: `远程设备「${next.device}」服务已成功更新${status?.localVersion ? `至 v${status.localVersion}` : ""}`,
              });
            }
          }
        })
        .catch(() => {
          /* retry next tick */
        });
    }, 650);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [inlineUpgradeJob?.running, upgradeBatchRunning, load, onChanged, status?.localVersion]);

  const loadSshConfigHosts = useCallback(async () => {
    setSshConfigLoading(true);
    try {
      const res = await fetchJson<SshConfigHostsResponse>("/api/ssh/config-hosts");
      setSshConfigHosts(res.hosts);
      setSshConfigPath(res.configPath);
    } catch {
      setSshConfigHosts([]);
    } finally {
      setSshConfigLoading(false);
    }
  }, []);

  useEffect(() => {
    if (composerOpen && composerMode === "ssh" && !editingDevice) {
      void loadSshConfigHosts();
    }
  }, [composerOpen, composerMode, editingDevice, loadSshConfigHosts]);

  const applySshConfigHost = (alias: string) => {
    setSelectedSshConfigAlias(alias);
    if (!alias) return;
    const entry = sshConfigHosts.find((h) => h.alias === alias);
    if (!entry) return;
    setSshHost(entry.alias);
    setSshUser(entry.user);
    setSshPort(String(entry.port || 22));
    setSshDevice(entry.alias);
    setSshIdentityFile(entry.identityFile);
    setSshAuthType("key");
    setSshPassword("");
    setSshKeyPassphrase("");
    setFormError(null);
    setKeySetupFeedback(null);
    if (entry.hasProxy) {
      setSshNetworkMode("tunnel");
      setSshDirectUrl("");
    } else if (entry.hostName && entry.hostName !== entry.alias) {
      const hostForUrl =
        entry.hostName.includes(":") && !entry.hostName.startsWith("[")
          ? `[${entry.hostName}]`
          : entry.hostName;
      setSshDirectUrl(`http://${hostForUrl}:${sshRemotePort || "3849"}`);
    } else {
      setSshDirectUrl("");
    }
    if (entry.identityEncrypted) {
      window.setTimeout(() => {
        sshKeyPassphraseInputRef.current?.focus();
      }, 60);
    }
  };

  const resetComposer = () => {
    if (provisionJob?.running) return;
    setComposerOpen(false);
    setEditingDevice(null);
    setPeerDevice("");
    setPeerUrl("");
    clearComposerSecrets();
    setSelectedSshConfigAlias("");
    setFormError(null);
    setProvisionJob(null);
    setShowProvisionLogs(false);
  };

  const openAddComposer = (initialMode: ComposerMode = "ssh") => {
    setEditingDevice(null);
    setComposerMode(initialMode);
    setPeerDevice("");
    setPeerUrl("");
    clearComposerSecrets();
    setSelectedSshConfigAlias("");
    setFormError(null);
    setProvisionJob(null);
    setShowProvisionLogs(false);
    setConfirmRemoveDevice(null);
    setComposerOpen(true);
  };

  const openEditComposer = (peer: RemotePeerInfo) => {
    setEditingDevice(peer.device);
    setComposerMode("manual");
    setPeerDevice(peer.device);
    setPeerUrl(peer.baseUrl);
    clearComposerSecrets();
    setFormError(null);
    setProvisionJob(null);
    setConfirmRemoveDevice(null);
    setComposerOpen(true);
  };

  const handlePairCodeChange = (raw: string) => {
    setPeerToken("");
    setPairCodeInput(raw);
    setFormError(null);
    if (!raw.trim()) {
      setPairParseError(null);
      setPairParsed(false);
      return;
    }
    const result = parsePairCode(raw);
    if (result.ok) {
      setPeerDevice(result.device);
      setPeerUrl(result.baseUrl);
      setPeerToken(result.token);
      setPairParseError(null);
      setPairParsed(true);
    } else {
      setPairParseError(result.error);
      setPairParsed(false);
    }
  };

  const handleProbePeer = useCallback(
    async (device: string) => {
      setPeerProbes((prev) => ({ ...prev, [device]: { state: "testing" } }));
      try {
        const res = await fetchJson<{ total?: number }>(
          `/api/remote-node/peer/${encodeURIComponent(device)}/sessions?limit=1`,
        );
        let summarySuffix = "";
        try {
          const synced = await fetchJson<RemoteNodeStatus>("/api/remote-node/sync", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ device }),
          });
          syncFromStatus(synced);
          const peerInfo = synced.peers.find((item) => item.device === device);
          if (peerInfo?.summary?.status === "ok") {
            summarySuffix = " · 总览用量已同步";
            onChanged?.();
          } else if (peerInfo?.summary?.status === "upgrade_required") {
            summarySuffix = " · 远端需升级以同步总览";
          }
        } catch {
          // Best-effort summary sync; session connectivity already succeeded.
        }
        setPeerProbes((prev) => ({
          ...prev,
          [device]: {
            state: "ok",
            text: `已连通 · 共 ${res.total ?? 0} 个会话${summarySuffix}`,
          },
        }));
      } catch (err: unknown) {
        setPeerProbes((prev) => ({
          ...prev,
          [device]: {
            state: "error",
            text: err instanceof Error ? err.message : "连接失败",
          },
        }));
      }
    },
    [onChanged, syncFromStatus],
  );

  const handleUpgradePeer = (peer: RemotePeerInfo) => {
    if (isDeploying || busy) return;
    const target = peer.sshTarget ?? peer.tunnel;
    if ((!target || !target.host.trim()) && !peer.wslUpgradeable) {
      openManualUpgradeComposer(peer);
      return;
    }
    resetComposer();
    setShowUpgradeLogs(false);
    enqueueRemoteUpgrades([peer]);
  };

  const handleUpgradeAllOutdated = (peersToUpgrade: RemotePeerInfo[]) => {
    if (isDeploying || busy || peersToUpgrade.length === 0) return;
    const autoUpgradable = peersToUpgrade.filter((p) => {
      const t = p.sshTarget ?? p.tunnel;
      return Boolean((t && t.host.trim()) || p.wslUpgradeable);
    });
    if (autoUpgradable.length === 0) return;
    resetComposer();
    setShowUpgradeLogs(false);
    enqueueRemoteUpgrades(autoUpgradable);
  };

  const rejectSshField = (field: string, message: string) => {
    setFormError(message);
    setShowSshAdvanced(true);
    requestAnimationFrame(() => document.getElementById(field)?.focus());
  };

  const handleStartProvision = async () => {
    setFormError(null);
    setKeySetupFeedback(null);
    const host = sshHost.trim();
    const device = (sshDevice.trim() || host).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "-");
    const parsedSshPort = Number(sshPort);
    const parsedRemotePort = Number(sshRemotePort);
    const parsedWebPort = Number(sshWebPort);

    if (!host) {
      setFormError("请填写 SSH 主机地址（IP、域名或 ~/.ssh/config 别名）。");
      return;
    }
    if (!Number.isInteger(parsedSshPort) || parsedSshPort < 1 || parsedSshPort > 65535) {
      return rejectSshField("remote-ssh-port", "SSH 端口必须为 1 ~ 65535 的整数。");
    }
    if (!Number.isInteger(parsedRemotePort) || parsedRemotePort < 1 || parsedRemotePort > 65535) {
      return rejectSshField("remote-node-port", "远端只读节点端口必须为 1 ~ 65535 的整数。");
    }
    if (!Number.isInteger(parsedWebPort) || parsedWebPort < 1 || parsedWebPort > 65535) {
      return rejectSshField("remote-web-port", "远端 Web 端口必须为 1 ~ 65535 的整数。");
    }
    const directUrl = sshDirectUrl.trim();
    if (sshNetworkMode === "direct" && directUrl &&
        (!/^https?:\/\/[^\s/\\?#]/i.test(directUrl) || !URL.canParse(directUrl))) {
      return rejectSshField("remote-direct-url", "请填写有效的直连 URL（http:// 或 https://）。");
    }
    if (sshAuthType === "password" && !sshPassword.trim()) {
      setFormError("已选择临时密码登录，请输入 SSH 密码（仅本次使用，不会保存）。");
      return;
    }

    setBusy(true);
    setNotice(null);
    setShowProvisionLogs(false);
    try {
      const body = JSON.stringify({
        device,
        sshHost: host,
        sshPort: parsedSshPort,
        sshUser: sshUser.trim(),
        identityFile: sshAuthType === "key" ? sshIdentityFile.trim() : "",
        sshPassword: sshAuthType === "password" ? sshPassword : null,
        sshKeyPassphrase:
          sshAuthType === "key" && sshKeyPassphrase.length > 0 ? sshKeyPassphrase : null,
        installSshKey:
          sshAuthType === "password" || (sshAuthType === "key" && sshKeyPassphrase.length > 0)
            ? sshInstallKey || sshNetworkMode === "tunnel"
            : false,
        mode: sshNetworkMode,
        remotePort: parsedRemotePort,
        webPort: parsedWebPort,
        directUrl: sshNetworkMode === "direct" ? directUrl : "",
        localPackagePath: sshLocalPkg.trim(),
        forceReinstall: sshForceReinstall,
      });
      clearComposerSecrets();
      const initial = await fetchJson<ProvisionJobState>("/api/remote-node/provision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      setProvisionJob(initial);
    } catch (err: unknown) {
      setFormError(
        `启动部署失败：${err instanceof Error ? formatRemoteError(err.message) : "未知错误"}`,
      );
    } finally {
      setBusy(false);
    }
  };

  const handleInstallSshKeyOnly = async (mode: "password" | "passphrase" = "password") => {
    setFormError(null);
    setKeySetupFeedback(null);
    const host = sshHost.trim();
    const parsedSshPort = Number(sshPort);
    if (!host) {
      setFormError("请先填写 SSH 主机地址。");
      return;
    }
    if (!Number.isInteger(parsedSshPort) || parsedSshPort < 1 || parsedSshPort > 65535) {
      return rejectSshField("remote-ssh-port", "SSH 端口必须为 1 ~ 65535 的整数。");
    }
    if (mode === "password" && !sshPassword.trim()) {
      setFormError("请输入 SSH 密码（仅本次配置免密密钥使用，绝不保存）。");
      return;
    }
    if (mode === "passphrase" && !sshKeyPassphrase) {
      setFormError("请输入加密私钥的口令（仅本次验证并授权专用免密密钥，绝不保存）。");
      return;
    }
    setKeySetupBusy(true);
    try {
      const body = JSON.stringify({
        host,
        port: parsedSshPort,
        user: sshUser.trim(),
        password: mode === "password" ? sshPassword : "",
        keyPassphrase: mode === "passphrase" ? sshKeyPassphrase : null,
        identityFile: sshIdentityFile.trim(),
      });
      clearComposerSecrets();
      const res = await fetchJson<{
        ok: boolean;
        keyPath: string;
        verifiedPasswordless: boolean;
        message: string;
      }>("/api/ssh/install-key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      if (res.keyPath) {
        setSshIdentityFile(res.keyPath);
      }
      if (res.ok && res.verifiedPasswordless) {
        setSshAuthType("key");
        setKeySetupFeedback({ kind: "ok", text: res.message });
      } else {
        setKeySetupFeedback({ kind: "error", text: res.message });
      }
    } catch (err: unknown) {
      setKeySetupFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : "自动配置免密密钥失败",
      });
    } finally {
      setKeySetupBusy(false);
    }
  };

  const switchToPasswordAutoKey = () => {
    clearComposerSecrets();
    setSshAuthType("password");
    setSshInstallKey(true);
    setFormError(null);
    setKeySetupFeedback(null);
    window.setTimeout(() => {
      sshPasswordInputRef.current?.focus();
      sshPasswordInputRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 60);
  };

  const handleSavePeer = async (testAfterSave: boolean) => {
    if (!status) return;
    setFormError(null);
    const device = (editingDevice ?? peerDevice).trim();
    const isEditingTunnel = Boolean(
      editingDevice && status.peers.find((p) => p.device === editingDevice)?.tunnel,
    );
    const normalizedUrl = isEditingTunnel && peerUrl.trim().startsWith("ssh-tunnel://")
      ? peerUrl.trim()
      : normalizePeerUrl(peerUrl);
    const token = peerToken.trim();

    if (!device) {
      setFormError("请填写设备名称（如 wsl、WorkMac）。");
      return;
    }
    if (!normalizedUrl) {
      setFormError("请填写远程节点地址（如 http://127.0.0.1:3849）。");
      return;
    }
    if (!normalizedUrl.startsWith("ssh-tunnel://")) {
      try {
        const parsed = new URL(normalizedUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          setFormError("远程节点地址必须使用 http:// 或 https:// 协议。");
          return;
        }
      } catch {
        setFormError("远程节点地址格式无效，请检查 IP/域名与端口。");
        return;
      }
    }

    const existingPeer = status.peers.find((p) => p.device === device);
    if (!editingDevice && existingPeer) {
      setFormError(`已存在名为「${device}」的远程设备，请更换名称或直接编辑该设备。`);
      return;
    }
    if (!existingPeer?.hasToken && !token) {
      setFormError("首次添加远程设备必须填写访问令牌（或使用「粘贴配对码」导入）。");
      return;
    }

    setBusy(true);
    setNotice(null);
    try {
      const preservedTarget = existingPeer?.sshTarget ?? existingPeer?.tunnel;
      const nextList = [
        ...status.peers.filter((p) => p.device !== device).map(serializePeerKeep),
        {
          device,
          baseUrl: normalizedUrl,
          token: token || undefined,
          enabled: existingPeer ? existingPeer.enabled !== false : true,
          ...(isEditingTunnel && existingPeer?.tunnel
            ? {
                sshTunnel: {
                  host: existingPeer.tunnel.host,
                  port: existingPeer.tunnel.port,
                  user: existingPeer.tunnel.user,
                  identityFile: existingPeer.tunnel.identityFile,
                  remotePort: existingPeer.tunnel.remotePort,
                },
              }
            : {}),
          ...(preservedTarget
            ? {
                sshTarget: {
                  host: preservedTarget.host,
                  port: preservedTarget.port,
                  user: preservedTarget.user,
                  identityFile: preservedTarget.identityFile,
                  remotePort: preservedTarget.remotePort,
                },
              }
            : {}),
        },
      ];
      clearComposerSecrets();
      const next = await fetchJson<RemoteNodeStatus>("/api/remote-node/peers", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ peers: nextList }),
      });
      syncFromStatus(next);
      onChanged?.();
      resetComposer();
      setNotice({
        kind: "ok",
        text: editingDevice
          ? `已更新远程设备「${device}」`
          : `已添加远程设备「${device}」${testAfterSave ? "，正在测试连通性…" : ""}`,
      });
      if (testAfterSave) {
        void handleProbePeer(device);
      }
    } catch (err: unknown) {
      setFormError(
        `保存失败：${err instanceof Error ? formatRemoteError(err.message) : "未知错误"}`,
      );
    } finally {
      setBusy(false);
    }
  };

  const handleRemovePeer = async (device: string) => {
    if (!status) return;
    setBusy(true);
    setNotice(null);
    try {
      const nextList = status.peers
        .filter((p) => p.device !== device)
        .map(serializePeerKeep);
      const next = await fetchJson<RemoteNodeStatus>("/api/remote-node/peers", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ peers: nextList }),
      });
      syncFromStatus(next);
      onChanged?.();
      setConfirmRemoveDevice(null);
      setPeerProbes((prev) => {
        const copy = { ...prev };
        delete copy[device];
        return copy;
      });
      setNotice({ kind: "ok", text: `已移除远程设备「${device}」` });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `移除失败：${err instanceof Error ? formatRemoteError(err.message) : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const changePeerState = async (device: string, patch: { enabled: boolean } | { visible: boolean }) => {
    if (!status || changingDevice) return;
    setChangingDevice(true);
    setNotice(null);
    try {
      const next = await fetchJson<RemoteNodeStatus>("/api/remote-node/peer-state", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ device, ...patch }),
      });
      // Keep unsaved sharing form fields intact.
      setStatus(next);
      onOutdatedCountChange?.(next.outdatedPeerCount ?? 0);
      if ("enabled" in patch && !patch.enabled) {
        setPeerProbes((prev) => {
          const copy = { ...prev };
          delete copy[device];
          return copy;
        });
      }
      window.dispatchEvent(new Event("dm:device-state"));
      onChanged?.();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `切换「${device}」状态失败：${err instanceof Error ? formatRemoteError(err.message) : "未知错误"}`,
      });
    } finally {
      setChangingDevice(false);
    }
  };

  const handleRetryPeer = async (device: string) => {
    setRetryingPeers((prev) => ({ ...prev, [device]: true }));
    setPeerProbes((prev) => ({ ...prev, [device]: { state: "testing" } }));
    setNotice(null);
    try {
      const next = await fetchJson<RemoteNodeStatus>(
        `/api/remote-node/peer/${encodeURIComponent(device)}/retry`,
        { method: "POST" },
      );
      syncFromStatus(next);
      onChanged?.();
      const updated = next.peers.find((p) => p.device === device);
      if (updated && !updated.unreachable && updated.summary?.status === "ok") {
        setPeerProbes((prev) => ({
          ...prev,
          [device]: { state: "ok", text: "已重新连通" },
        }));
        setNotice({ kind: "ok", text: `远程设备「${device}」已重新连通并同步摘要` });
      } else {
        const reason = updated?.summary?.error || updated?.tunnel?.error || "仍无法连接远端节点";
        setPeerProbes((prev) => ({
          ...prev,
          [device]: { state: "error", text: reason },
        }));
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? formatRemoteError(err.message) : "重试连接失败";
      setPeerProbes((prev) => ({ ...prev, [device]: { state: "error", text: msg } }));
    } finally {
      setRetryingPeers((prev) => {
        const copy = { ...prev };
        delete copy[device];
        return copy;
      });
    }
  };

  const handleSaveRemotePollInterval = async (nextSecStr: string) => {
    const sec = Number(nextSecStr);
    if (!Number.isFinite(sec) || sec < 5 || sec > 3600) return;
    setPollIntervalSaving(true);
    setNotice(null);
    try {
      const next = await fetchJson<RemoteNodeStatus>("/api/remote-node/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remotePollIntervalSec: Math.round(sec) }),
      });
      syncFromStatus(next);
      const label =
        REMOTE_POLL_INTERVAL_OPTIONS.find((o) => o.value === String(Math.round(sec)))?.label ??
        `每 ${Math.round(sec)} 秒`;
      setNotice({ kind: "ok", text: `远程同步间隔已更新为「${label}」（立即生效）` });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `保存远程同步间隔失败：${err instanceof Error ? formatRemoteError(err.message) : "未知错误"}`,
      });
    } finally {
      setPollIntervalSaving(false);
    }
  };

  const handleSaveNode = async (overrideShare?: boolean) => {
    const nextShare = overrideShare ?? shareEnabled;
    const parsedPort = Number(portInput);
    if (nextShare && (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535)) {
      setNotice({ kind: "error", text: "监听端口必须为 0 ~ 65535 的整数（建议 3849）" });
      document.getElementById("remote-listen-port")?.focus();
      return;
    }
    const effectiveHost =
      listenMode === "loopback"
        ? "127.0.0.1"
        : listenMode === "lan"
          ? "0.0.0.0"
          : bindHost.trim() || "127.0.0.1";

    setBusy(true);
    setNotice(null);
    try {
      const next = await fetchJson<RemoteNodeStatus>("/api/remote-node/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: nextShare,
          allowRemoteRead: nextShare,
          bindHost: effectiveHost,
          port: Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 3849,
          advertiseUrl: advertiseUrl.trim(),
        }),
      });
      syncFromStatus(next);
      if (next.error) {
        setNotice({
          kind: "error",
          text: `配置已保存，但服务未能启动：${formatRemoteError(next.error)}`,
        });
      } else {
        setNotice({
          kind: "ok",
          text: next.running
            ? `本机只读共享服务已启动：${next.listenUrl}`
            : nextShare && !next.hasToken
              ? "配置已保存，请点击下方「生成配对令牌」以激活只读服务"
              : "已关闭本机只读共享服务",
        });
      }
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `保存失败：${err instanceof Error ? formatRemoteError(err.message) : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRotateToken = async () => {
    setRevealedToken(null);
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetchJson<{ ok: boolean; token: string; status: RemoteNodeStatus }>(
        "/api/remote-node/rotate-token",
        { method: "POST" },
      );
      setRevealedToken(res.token);
      syncFromStatus(res.status);
      setNotice({
        kind: "ok",
        text: "已生成新的配对令牌（旧令牌已立即失效）。请点击「复制配对码」并在另一台设备粘贴。",
      });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `生成令牌失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCopyPairCode = async () => {
    if (!revealedToken) return;
    const baseUrl = advertiseUrl.trim() || status?.listenUrl || `http://127.0.0.1:${portInput || "3849"}`;
    const label = (deviceName ?? "").trim() || "tokenpulse-node";
    const payload = JSON.stringify({
      device: label,
      baseUrl,
      token: revealedToken,
    });
    const encoded = `tokenpulse-pair:${encodeBase64Utf8(payload)}`;
    try {
      await navigator.clipboard.writeText(encoded);
      setTokenCopied("pair");
      window.setTimeout(() => setTokenCopied(null), 2000);
      setNotice({
        kind: "ok",
        text: `已复制配对码（设备名：${label}），可直接粘贴到另一台设备的「粘贴配对码」框中`,
      });
    } catch {
      setNotice({ kind: "error", text: "配对码复制失败，请检查剪贴板权限" });
    }
  };

  const inputClass =
    "num h-8 w-full rounded-[var(--control-radius)] border border-border/80 bg-input px-3 text-xs text-foreground transition-colors focus:border-primary focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-50";

  const peers = status?.peers ?? [];
  const localVersion = status?.localVersion ?? "";
  const enabledPeers = peers.filter((p) => p.enabled !== false);
  const onlineCount = enabledPeers.filter((p) => {
    const probe = peerProbes[p.device];
    return !p.unreachable && (probe ? probe.state === "ok" : p.summary?.status === "ok");
  }).length;
  const outdatedPeers = peers.filter((p) => p.enabled !== false && Boolean(p.updateAvailable));
  const sshUpgradableOutdated = outdatedPeers.filter((p) => {
    const t = p.sshTarget ?? p.tunnel;
    return Boolean((t && t.host.trim()) || p.wslUpgradeable);
  });
  const normalizedPreview =
    peerUrl.trim() && !peerUrl.trim().startsWith("ssh-tunnel://")
      ? normalizePeerUrl(peerUrl)
      : "";
  const urlWasAutoPrefixed =
    Boolean(normalizedPreview) && normalizedPreview !== peerUrl.trim().replace(/\/+$/, "");
  const isDeploying = Boolean(provisionJob?.running);
  const isUpgrading = upgradeBatchRunning || Boolean(inlineUpgradeJob?.running);

  // Map backend 5-step provision progress into concise 3-phase remote upgrade UX
  const summarizeUpgradeProgress = (job: ProvisionJobState) => {
    const steps = job.steps ?? [];
    const total = Math.max(steps.length, 1);
    const doneCount = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
    const activeIdx = steps.findIndex((s) => s.status === "running" || s.status === "error");
    const percent = job.ok
      ? 100
      : Math.min(95, Math.max(12, Math.round(((doneCount + (activeIdx >= 0 ? 0.5 : 0)) / total) * 100)));
    const phaseLabel = job.ok
      ? `已更新至 v${localVersion || "最新"}并恢复同步`
      : job.ok === false
        ? steps.find((s) => s.status === "error")?.detail || job.error || "远程更新中止"
        : activeIdx <= 0
          ? job.mode === "wsl"
            ? "正在探测本地 WSL 运行环境…"
            : "正在连接远程主机并检查运行环境…"
          : activeIdx === 1
            ? `正在推送并热替换 v${localVersion || "新版"} 服务端程序…`
            : activeIdx <= 3
              ? job.mode === "wsl"
                ? "正在重启 WSL 后台服务…"
                : "正在重启远程后台服务…"
              : "正在校验新版本连通性与摘要同步…";
    return { percent, phaseLabel };
  };

  return (
    <div className="space-y-4 text-xs">
      {loadError ? (
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
          {loadError}
        </div>
      ) : null}

      {notice ? (
        <div
          role={notice.kind === "error" ? "alert" : "status"}
          className={`flex items-center justify-between gap-2 rounded-md border px-3.5 py-2.5 text-xs ${
            notice.kind === "error"
              ? "border-destructive/40 bg-destructive/10 text-destructive"
              : "border-success/40 bg-success/10 text-success"
          }`}
        >
          <span className="num">{notice.text}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setNotice(null)}
            className="shrink-0 opacity-75 hover:opacity-100"
          >
            <IconClose size={13} />
          </button>
        </div>
      ) : null}

      {/* Card 1: Remote devices this machine connects TO */}
      <section className="tp-well p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="t-set-group">远程设备</h2>
              <span className="num rounded-full bg-secondary px-2 py-0.5 font-mono text-[11px] font-medium text-muted-foreground">
                已配置 {peers.length} 台 · 已启用 {enabledPeers.length} 台 · 在线 {onlineCount} 台
              </span>
            </div>
            <p className="t-set-desc mt-0.5">
              可通过 SSH 安装并连接远程节点。关闭连接会停止轮询并保留历史。关闭显示会从各页面和后续 CC Switch 写入中排除该设备，已写入的记录会保留。
            </p>
          </div>
          {!readOnly ? (
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-muted-foreground">远程同步间隔</span>
                <SingleSelect
                  ariaLabel="远程同步间隔"
                  disabled={busy || pollIntervalSaving}
                  value={String(status?.remotePollIntervalSec ?? 15)}
                  onChange={(val) => void handleSaveRemotePollInterval(val)}
                  className="h-8 min-w-[132px] bg-background hover:bg-secondary/40"
                  align="right"
                  options={
                    REMOTE_POLL_INTERVAL_OPTIONS.some(
                      (o) => o.value === String(status?.remotePollIntervalSec ?? 15),
                    )
                      ? REMOTE_POLL_INTERVAL_OPTIONS
                      : [
                          {
                            value: String(status?.remotePollIntervalSec ?? 15),
                            label: `每 ${status?.remotePollIntervalSec ?? 15} 秒`,
                          },
                          ...REMOTE_POLL_INTERVAL_OPTIONS,
                        ]
                  }
                />
              </div>
              {!composerOpen ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => openAddComposer("ssh")}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground shadow-sm hover:opacity-90 disabled:opacity-45"
                >
                  <IconPlus size={13} />
                  <span>添加远程设备</span>
                </button>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Version mismatch banner when local app is newer than connected remote peers */}
        {!readOnly && outdatedPeers.length > 0 && !isDeploying && !isUpgrading ? (
          <div className="num mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3 text-xs">
            <div className="space-y-0.5">
              <div className="font-medium text-warning">
                检测到 {outdatedPeers.length} 台远程设备服务版本低于本机
                {localVersion ? `（v${localVersion}）` : ""}
              </div>
              <p className="text-[11px] text-muted-foreground">
                本机软件更新后，同步更新远端服务可确保总览汇总、额度与新功能完整生效。
              </p>
            </div>
            {sshUpgradableOutdated.length > 0 ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleUpgradeAllOutdated(sshUpgradableOutdated)}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground shadow-sm hover:opacity-90 disabled:opacity-45"
              >
                <IconDownload size={13} />
                <span>
                  {sshUpgradableOutdated.length === 1
                    ? `更新 ${sshUpgradableOutdated[0]!.device}${localVersion ? ` 至 v${localVersion}` : ""}`
                    : `一键更新全部远端 (${sshUpgradableOutdated.length})`}
                </span>
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Compact batch upgrade status bar */}
        {isUpgrading && upgradeBatchTotal > 1 ? (
          <div aria-live="polite" className="num mt-4 flex items-center justify-between gap-3 border-t border-border/60 pt-3 text-xs">
            <div className="flex items-center gap-2 font-medium text-primary">
              <IconRefresh size={13} className="icon-spin" />
              <span>
                正在批量更新远程服务（{Math.min(upgradeBatchDone + 1, upgradeBatchTotal)} / {upgradeBatchTotal}）：
                当前处理 {inlineUpgradeJob?.device}
              </span>
            </div>
            <span className="num text-[11px] text-muted-foreground">
              队列剩余 {upgradeQueue.length} 台
            </span>
          </div>
        ) : null}

        {/* Guided Add / Edit Form */}
        {composerOpen && !readOnly ? (
          <div className="mt-4 divide-y divide-border/60 border-t border-border/60 pt-4">
            <div className="flex items-center justify-between gap-2 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-foreground">
                  {editingDevice ? `编辑远程设备 · ${editingDevice}` : "添加远程设备"}
                </h3>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {editingDevice
                    ? "可修改远程节点地址或更新令牌；令牌留空将自动保留原值"
                    : "推荐直接通过 SSH 自动在远端免 sudo 安装并启动服务；若远端已装好 TokenPulse，也可直接粘贴配对码"}
                </p>
              </div>
              <button
                type="button"
                disabled={isDeploying}
                aria-label="关闭表单"
                onClick={resetComposer}
                className="rounded-md p-1 text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-40"
              >
                <IconClose size={14} />
              </button>
            </div>

            {/* Mode Switcher (only when adding) */}
            {!editingDevice ? (
              <div className="flex flex-wrap gap-1 py-3">
                {(
                  [
                    { id: "ssh", label: "SSH 一键部署（推荐）" },
                    { id: "pair", label: "粘贴配对码" },
                    { id: "manual", label: "手动填写" },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
aria-pressed={composerMode === tab.id}
                    type="button"
                    disabled={isDeploying}
                    onClick={() => {
                      if (tab.id !== composerMode) clearComposerSecrets();
                      setComposerMode(tab.id);
                      setFormError(null);
                    }}
                    className={`rounded px-3 py-1 text-xs font-medium transition-colors ${
                      composerMode === tab.id
                        ? "bg-primary text-primary-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            ) : null}

            {/* Tab 1: SSH One-Click Provisioning */}
            {composerMode === "ssh" && !editingDevice ? (
                <div className="divide-y divide-border/50 [&>*]:py-3">
                  <div className="text-[11px] leading-relaxed text-muted-foreground">
                  本机下载/缓存 Linux 服务端后经 SSH 管道直传并免 <code className="font-mono">sudo</code> 解压到远端{" "}
                  <code className="font-mono">~/.local/bin/tokenpulse</code>，自动生成随机令牌、启动后台服务并完成配对——<strong>远端服务器无需能访问 GitHub</strong>。
                </div>

                {sshConfigHosts.length > 0 || sshConfigLoading ? (
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">
                        从本机 SSH 配置快速填充{" "}
                        <span className="num font-normal text-muted-foreground">
  （{sshConfigPath ? "~/.ssh/config" : "本机配置"} · 共 {sshConfigHosts.length} 个主机）
                        </span>
                      </span>
                      <button
                        type="button"
                        disabled={busy || isDeploying || sshConfigLoading}
                        onClick={() => void loadSshConfigHosts()}
                        className="text-[11px] font-medium text-primary hover:underline disabled:opacity-45"
                      >
                        {sshConfigLoading ? "读取中…" : "重新读取"}
                      </button>
                    </div>
                    <SingleSelect
                      ariaLabel="选择本机 SSH 配置中的主机"
                      disabled={busy || isDeploying || keySetupBusy || sshConfigLoading}
                      value={selectedSshConfigAlias}
                      onChange={applySshConfigHost}
                      placeholder="选择 ~/.ssh/config 中的主机自动填入（可留空手动填写）"
                      className="h-8 w-full bg-background hover:bg-secondary/40"
                      searchable
                      options={[
                        ...(selectedSshConfigAlias
                          ? [{ value: "", label: "不从配置填充（清除选择）" }]
                          : []),
                        ...sshConfigHosts.map((h) => {
                          const target = `${h.user ? `${h.user}@` : ""}${h.hostName}${h.port && h.port !== 22 ? `:${h.port}` : ""}`;
                          const badge = [
                            h.hasProxy ? "跳板机" : "",
                            h.identityEncrypted ? "加密私钥" : "",
                          ]
                            .filter(Boolean)
                            .join(" · ");
                          return {
                            value: h.alias,
                            label: h.alias,
                            meta: target,
                            badge: badge || undefined,
                          };
                        }),
                      ]}
                    />
                    {selectedSshConfigAlias ? (() => {
                      const picked = sshConfigHosts.find((h) => h.alias === selectedSshConfigAlias);
                      if (!picked) return null;
                      return (
                        <div className="space-y-1 text-[11px] text-muted-foreground">
                          <div>
                            已载入 <code className="font-mono text-foreground">{picked.alias}</code>
                            {picked.hostName !== picked.alias ? (
                              <>
                                {" → "}
                                <code className="font-mono">{picked.hostName}</code>
                              </>
                            ) : null}
                            {picked.hasProxy ? "（检测到 ProxyJump/ProxyCommand，已自动切换为内置 SSH 隧道模式）" : ""}
                          </div>
                          {picked.identityEncrypted ? (
                            <div className="text-warning">
                              检测到所关联私钥已设置口令，请在下方「私钥口令」中填入解锁口令（登录一次后将自动授权专用免密密钥，不改动原私钥）。
                            </div>
                          ) : null}
                        </div>
                      );
                    })() : null}
                  </div>
                ) : null}

                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <label className="flex flex-col gap-1.5 sm:col-span-2">
                    <span className="text-xs font-medium text-foreground">
                      SSH 主机地址 <span className="text-destructive">*</span>
                    </span>
                    <input
                      type="text"
spellCheck={false}
autoComplete="off"
                      disabled={busy || isDeploying}
                      value={sshHost}
                      onChange={(e) => {
                        setSshHost(e.target.value);
                        setFormError(null);
                      }}
                      placeholder="例如：192.168.1.50、100.x.y.z 或 ~/.ssh/config 别名"
                      className={`${inputClass} font-mono`}
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-foreground">SSH 用户名</span>
                    <input
                      type="text"
spellCheck={false}
autoComplete="off"
                      disabled={busy || isDeploying}
                      value={sshUser}
                      onChange={(e) => setSshUser(e.target.value)}
                      placeholder="例如：ubuntu（别名可留空）"
                      className={inputClass}
                    />
                  </label>
                  <label className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-foreground">SSH 端口</span>
                    <input
                      type="number"
spellCheck={false}
autoComplete="off"
                      min={1}
                      max={65535}
                      disabled={busy || isDeploying}
id="remote-ssh-port"
                      value={sshPort}
                      onChange={(e) => setSshPort(e.target.value)}
                      className={`${inputClass} font-mono`}
                    />
                  </label>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-foreground">设备显示名称</span>
                    <input
                      type="text"
spellCheck={false}
autoComplete="off"
                      disabled={busy || isDeploying}
                      value={sshDevice}
                      onChange={(e) => setSshDevice(e.target.value)}
                      placeholder={sshHost.trim() ? `留空默认使用：${sshHost.trim()}` : "例如：gpu-server、公司开发机"}
                      className={inputClass}
                    />
                  </label>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-foreground">SSH 登录认证</span>
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        disabled={busy || isDeploying}
                        aria-pressed={sshAuthType === "key"}
                        onClick={() => {
                          if (sshAuthType !== "key") clearComposerSecrets();
                          setSshAuthType("key");
                        }}
                        className={`h-8 flex-1 rounded-[var(--control-radius)] border text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                          sshAuthType === "key"
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border/80 bg-background text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        SSH 密钥登录
                      </button>
                      <button
                        type="button"
                        disabled={busy || isDeploying || keySetupBusy}
                        aria-pressed={sshAuthType === "password"}
                        onClick={() => {
                          if (sshAuthType !== "password") clearComposerSecrets();
                          setSshAuthType("password");
                        }}
                        className={`h-8 flex-1 rounded-[var(--control-radius)] border text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                          sshAuthType === "password"
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-border/80 bg-background text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        密码登录（自动配密钥）
                      </button>
                    </div>
                  </div>
                </div>

                {keySetupFeedback ? (
                  <div
                    role={keySetupFeedback.kind === "error" ? "alert" : "status"}
                    className={`text-[11px] ${keySetupFeedback.kind === "ok" ? "text-success" : "text-destructive"}`}
                  >
                    {keySetupFeedback.text}
                  </div>
                ) : null}

                {sshAuthType === "key" ? (
                  <div className="space-y-2.5">
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium text-foreground">
                          私钥文件路径 <span className="font-normal text-muted-foreground">（可选，留空自动使用 ~/.ssh/id_ed25519，请勿填 .pub 公钥）</span>
                        </span>
                        <button
                          type="button"
                          disabled={busy || isDeploying || keySetupBusy}
                          onClick={switchToPasswordAutoKey}
                          className="text-[11px] font-medium text-primary hover:underline disabled:opacity-45"
                        >
                          还没配免密？用密码一键配置密钥
                        </button>
                      </div>
                      <input
                        type="text"
spellCheck={false}
autoComplete="off"
                        disabled={busy || isDeploying || keySetupBusy}
aria-label="SSH 私钥文件路径"
                        value={sshIdentityFile}
                        onChange={(e) => setSshIdentityFile(e.target.value)}
                        placeholder="例如：C:\Users\你\.ssh\id_ed25519（留空自动查找默认私钥）"
                        className={`${inputClass} font-mono`}
                      />
                      {/\.pub$/i.test(sshIdentityFile.trim()) ? (
                        <p className="text-[11px] text-warning">
                          检测到填写了 <code className="font-mono">.pub</code> 公钥后缀；SSH 认证需要不带 <code className="font-mono">.pub</code> 的私钥文件，连接时将自动尝试使用同名私钥。
                        </p>
                      ) : null}
                    </div>
                    <div className="space-y-2">
                      <div className="flex flex-col gap-1.5">
                        <span className="text-xs font-medium text-foreground">
                          私钥口令（Passphrase）{" "}
                          <span className="font-normal text-muted-foreground">（可选，仅加密私钥需要；适用于禁止密码登录的服务器）</span>
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            ref={sshKeyPassphraseInputRef}
aria-label="SSH 私钥口令"
                            type={showSshKeyPassphrase ? "text" : "password"}
                            disabled={busy || isDeploying || keySetupBusy}
                            autoComplete="off"
spellCheck={false}
                            value={sshKeyPassphrase}
                            onChange={(e) => {
                              setSshKeyPassphrase(e.target.value);
                              setFormError(null);
                            }}
                            placeholder="私钥未设口令请留空；若设了口令仅本次经 SSH_ASKPASS 解锁，绝不保存"
                            className={`${inputClass} min-w-[200px] flex-1`}
                          />
                          <button
                            type="button"
                            onClick={() => setShowSshKeyPassphrase((v) => !v)}
                            className="tp-tool-btn tp-tool-btn-surface h-8 shrink-0 px-3 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                          >
                            {showSshKeyPassphrase ? "隐藏" : "显示"}
                          </button>
                          {sshKeyPassphrase.length > 0 ? (
                            <button
                              type="button"
                              disabled={busy || isDeploying || keySetupBusy || !sshHost.trim()}
                              onClick={() => void handleInstallSshKeyOnly("passphrase")}
                              className="h-8 shrink-0 rounded-[var(--control-radius)] bg-primary/10 px-3 text-xs font-medium text-primary shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.35)] transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                            >
                              {keySetupBusy ? "正在授权专用密钥…" : "仅配置专用免密密钥"}
                            </button>
                          ) : null}
                        </div>
                      </div>
                      {sshKeyPassphrase.length > 0 ? (
                        <div className="flex items-center justify-between gap-3">
                          <span className="text-[11px] text-muted-foreground">
                            登录后自动生成/写入专用无口令密钥 <code className="font-mono">~/.ssh/tokenpulse_ed25519</code> 到远端 <code className="font-mono">authorized_keys</code>（供隧道断线重连与后续更新免密使用，不改动你的原加密私钥）
                          </span>
                          <Switch
                            disabled={busy || isDeploying || keySetupBusy || sshNetworkMode === "tunnel"}
                            checked={sshInstallKey || sshNetworkMode === "tunnel"}
                            onCheckedChange={setSshInstallKey}
                            aria-label="自动配置专用免密密钥"
                          />
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-medium text-foreground">
                        SSH 临时密码 <span className="text-destructive">*</span>
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          ref={sshPasswordInputRef}
aria-label="SSH 临时密码"
                          type={showSshPassword ? "text" : "password"}
                          disabled={busy || isDeploying || keySetupBusy}
                          autoComplete="off"
spellCheck={false}
                          value={sshPassword}
                          onChange={(e) => {
                            setSshPassword(e.target.value);
                            setFormError(null);
                          }}
                          placeholder="仅本次经 SSH_ASKPASS 使用，软件自动配置免密后即刻丢弃，绝不保存"
                          className={`${inputClass} min-w-[200px] flex-1`}
                        />
                        <button
                          type="button"
                          onClick={() => setShowSshPassword((v) => !v)}
                          className="tp-tool-btn tp-tool-btn-surface h-8 shrink-0 px-3 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                        >
                          {showSshPassword ? "隐藏" : "显示"}
                        </button>
                        <button
                          type="button"
                          disabled={busy || isDeploying || keySetupBusy || !sshHost.trim() || !sshPassword.trim()}
                          onClick={() => void handleInstallSshKeyOnly()}
                          className="h-8 shrink-0 rounded-[var(--control-radius)] bg-primary/10 px-3 text-xs font-medium text-primary shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.35)] transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                        >
                          {keySetupBusy ? "正在配置密钥…" : "仅配置免密密钥"}
                        </button>
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[11px] text-muted-foreground">
                        自动检查/生成本机 <code className="font-mono">~/.ssh/id_ed25519</code> 并写入远端 <code className="font-mono">~/.ssh/authorized_keys</code>（开启后只需输这一次密码，部署与后续免密自动完成）
                      </span>
                      <Switch
                        disabled={busy || isDeploying || keySetupBusy || sshNetworkMode === "tunnel"}
                        checked={sshInstallKey || sshNetworkMode === "tunnel"}
                        onCheckedChange={setSshInstallKey}
                        aria-label="部署本机 SSH 公钥"
                      />
                    </div>
                  </div>
                )}

                {/* Network mode selection */}
                <div className="space-y-1.5">
                  <span className="block text-xs font-medium text-foreground">连接网络模式</span>
                  <div className="grid divide-y divide-border/50 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                    <button
                      type="button"
                      disabled={busy || isDeploying}
                      aria-pressed={sshNetworkMode === "direct"}
                      onClick={() => setSshNetworkMode("direct")}
                      className="py-2 text-left focus-visible:ring-2 focus-visible:ring-primary/40 sm:pr-3"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-foreground">直连模式（默认）</span>
                        {sshNetworkMode === "direct" ? (
                          <span className="rounded bg-primary px-1.5 py-0.5 text-[10px] font-medium text-primary-foreground">
                            已选
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                        适合局域网、Tailscale 或已放行端口的服务器。远端监听 <code className="num font-mono">0.0.0.0:{sshRemotePort || "3849"}</code>，本机直连。
                      </p>
                    </button>
                    <button
                      type="button"
                      disabled={busy || isDeploying}
                      aria-pressed={sshNetworkMode === "tunnel"}
                      onClick={() => setSshNetworkMode("tunnel")}
                      className="py-2 text-left focus-visible:ring-2 focus-visible:ring-primary/40 sm:pl-3"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-foreground">内置 SSH 隧道</span>
                        {sshNetworkMode === "tunnel" ? (
                          <span className="rounded bg-primary px-1.5 py-0.5 text-[10px] font-medium text-primary-foreground">
                            已选
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                        适合<strong>仅开放 22 端口</strong>的云服务器。远端仅监听 <code className="font-mono">127.0.0.1</code>，本机自动维护加密隧道并断线重连。
                      </p>
                    </button>
                  </div>
                </div>

                {/* Advanced options toggle */}
                <div>
                  <button
                    type="button"
                    aria-expanded={showSshAdvanced}
                    onClick={() => setShowSshAdvanced((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                  >
                    <IconChevronDown
                      size={13}
                      className={`transition-transform ${showSshAdvanced ? "rotate-180" : ""}`}
                    />
                    <span>高级选项（端口、自定义直连地址、离线本地包、强制重装）</span>
                  </button>
                  {showSshAdvanced ? (
                    <div className="mt-2.5 grid gap-3 sm:grid-cols-2">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-muted-foreground">远端只读节点端口</span>
                        <input
                          type="number"
spellCheck={false}
autoComplete="off"
                          min={1}
                          max={65535}
                          disabled={busy || isDeploying}
id="remote-node-port"
                          value={sshRemotePort}
                          onChange={(e) => setSshRemotePort(e.target.value)}
                          className={`${inputClass} font-mono`}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] text-muted-foreground">远端 Web 服务端口</span>
                        <input
                          type="number"
spellCheck={false}
autoComplete="off"
                          min={1}
                          max={65535}
                          disabled={busy || isDeploying}
id="remote-web-port"
                          value={sshWebPort}
                          onChange={(e) => setSshWebPort(e.target.value)}
                          className={`${inputClass} font-mono`}
                        />
                      </label>
                      {sshNetworkMode === "direct" ? (
                        <label className="flex flex-col gap-1 sm:col-span-2">
                          <span className="text-[11px] text-muted-foreground">
                            自定义直连 URL（可选，默认使用 http://{sshHost.trim() || "<SSH主机>"}:{sshRemotePort || "3849"}）
                          </span>
                          <input
                            type="text"
spellCheck={false}
autoComplete="off"
                            disabled={busy || isDeploying}
id="remote-direct-url"
                            value={sshDirectUrl}
                            onChange={(e) => setSshDirectUrl(e.target.value)}
                            placeholder="例如：http://100.x.y.z:3849 或 http://127.0.0.1:3849"
                            className={`${inputClass} font-mono`}
                          />
                        </label>
                      ) : null}
                      <label className="flex flex-col gap-1 sm:col-span-2">
                        <span className="text-[11px] text-muted-foreground">
                          本地 Linux 安装包路径（可选，留空自动从 GitHub Releases 下载并缓存）
                        </span>
                        <input
                          type="text"
spellCheck={false}
autoComplete="off"
                          disabled={busy || isDeploying}
                          value={sshLocalPkg}
                          onChange={(e) => setSshLocalPkg(e.target.value)}
                          placeholder="例如：D:\downloads\tokenpulse_2.8.0_amd64-headless.deb"
                          className={`${inputClass} font-mono`}
                        />
                      </label>
                      <div className="flex items-center justify-between gap-2 sm:col-span-2">
                        <span className="text-[11px] text-muted-foreground">
                          强制重新上传并覆盖安装（即使远端已有同版本）
                        </span>
                        <Switch
                          disabled={busy || isDeploying}
                          checked={sshForceReinstall}
                          onCheckedChange={setSshForceReinstall}
                          aria-label="强制重新安装"
                        />
                      </div>
                    </div>
                  ) : null}
                </div>

                {/* Live 5-Step Progress Card */}
                {provisionJob ? (
                  <div className="space-y-3" aria-live="polite">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground">
                        部署进度 · {provisionJob.device}（{provisionJob.mode === "tunnel" ? "内置 SSH 隧道" : "直连模式"}）
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          provisionJob.running
                            ? "bg-primary/15 text-primary"
                            : provisionJob.ok
                              ? "bg-success/15 text-success"
                              : "bg-destructive/15 text-destructive"
                        }`}
                      >
                        {provisionJob.running
                          ? "执行中…"
                          : provisionJob.ok
                            ? "部署并连通成功"
                            : "部署中止"}
                      </span>
                    </div>

                    <ol className="space-y-2">
                      {provisionJob.steps.map((step, idx) => (
                        <li key={step.id} className="flex items-start gap-2.5 text-xs">
                          <span
                            className={`num mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold ${
                              step.status === "done"
                                ? "bg-success/15 text-success"
                                : step.status === "running"
                                  ? "animate-pulse bg-primary/20 text-primary"
                                  : step.status === "error"
                                    ? "bg-destructive/15 text-destructive"
                                    : "bg-secondary text-muted-foreground"
                            }`}
                          >
                            {step.status === "done"
                              ? "✓"
                              : step.status === "error"
                                ? "✕"
                                : idx + 1}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div
                              className={`font-medium ${
                                step.status === "pending"
                                  ? "text-muted-foreground"
                                  : step.status === "error"
                                    ? "text-destructive"
                                    : "text-foreground"
                              }`}
                            >
                              {step.title}
                            </div>
                            {step.detail ? (
                              <div
                                className={`mt-0.5 break-words text-[11px] ${
                                  step.status === "error"
                                    ? "text-destructive"
                                    : "text-muted-foreground"
                                }`}
                              >
                                {step.detail}
                              </div>
                            ) : null}
                            {step.id === "ssh_probe" &&
                            step.status === "error" &&
                            sshAuthType === "key" &&
                            !provisionJob.running ? (
                              <div className="mt-2">
                                <button
                                  type="button"
                                  onClick={switchToPasswordAutoKey}
                                  className="inline-flex h-7 items-center rounded-[var(--control-radius)] bg-primary/10 px-2.5 text-[11px] font-medium text-primary shadow-[inset_0_0_0_1px_hsl(var(--primary)/0.35)] transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                                >
                                  改用密码登录并自动配置免密密钥
                                </button>
                              </div>
                            ) : null}
                          </div>
                        </li>
                      ))}
                    </ol>

                    {provisionJob.logs.length > 0 ? (
                      <div className="border-t border-border/50 pt-2">
                        <button
                          type="button"
                          aria-expanded={showProvisionLogs}
                          onClick={() => setShowProvisionLogs((v) => !v)}
                          className="num text-[11px] text-muted-foreground underline hover:text-foreground"
                        >
                          {showProvisionLogs ? "收起诊断日志" : `查看诊断日志（${provisionJob.logs.length} 条）`}
                        </button>
                        {showProvisionLogs ? (
                          <pre className="num mt-2 max-h-36 overflow-auto font-mono text-[10px] text-muted-foreground">
                            {provisionJob.logs.join("\n")}
                          </pre>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Tab 2: Pair Code Import */}
            {composerMode === "pair" && !editingDevice ? (
              <div className="mt-3 space-y-3">
                <div className="space-y-1.5">
                  <label htmlFor="remote-pair-code" className="block text-xs font-medium text-foreground">配对码</label>
                  <textarea
                    id="remote-pair-code"
                    spellCheck={false}
                    autoComplete="off"
                    rows={3}
                    disabled={busy}
                    value={pairCodeInput}
                    onChange={(e) => handlePairCodeChange(e.target.value)}
                    placeholder="在此粘贴从远程设备复制的配对码（tokenpulse-pair:… 或 dora-pair:…）"
className="w-full rounded-md border border-border/80 bg-input p-2.5 font-mono text-[11px] text-foreground focus:border-primary focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-50"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    适合远程机器已安装 TokenPulse 的场景：在远端「共享本机给其他设备」中复制配对码后粘贴到此即可。
                  </p>
                </div>

                <div aria-live="polite">
                  {pairParseError && <p className="text-[11px] text-destructive">{pairParseError}</p>}
                  {pairParsed && (
                    <div className="flex items-center gap-1.5 text-xs font-medium text-success">
                      <IconCheck size={13} />
                      <span>配对码解析成功，可核对或微调名称与地址后直接添加</span>
                    </div>
                  )}
                </div>
                {pairParsed ? (
                  <div className="space-y-3 border-t border-border/50 pt-3">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] font-medium text-foreground">设备名称</span>
                        <input
                          type="text"
spellCheck={false}
autoComplete="off"
                          disabled={busy}
                          value={peerDevice}
                          onChange={(e) => setPeerDevice(e.target.value)}
                          className={inputClass}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-[11px] font-medium text-foreground">远程节点地址</span>
                        <input
                          type="text"
spellCheck={false}
autoComplete="off"
                          disabled={busy}
                          value={peerUrl}
                          onChange={(e) => setPeerUrl(e.target.value)}
                          className={`${inputClass} font-mono`}
                        />
                      </label>
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      访问令牌：<span className="font-medium text-success">✓ 已自动识别并填充</span>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Tab 3: Manual Add / Edit */}
            {composerMode === "manual" || editingDevice ? (
              <div className="mt-3 space-y-3.5">
                <div className="grid gap-3.5 sm:grid-cols-2">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-foreground">
                      设备名称 <span className="text-destructive">*</span>
                    </span>
                    <input
                      type="text"
spellCheck={false}
autoComplete="off"
                      disabled={busy || Boolean(editingDevice)}
                      value={peerDevice}
                      onChange={(e) => {
                        setPeerDevice(e.target.value);
                        setFormError(null);
                      }}
                      placeholder="例如：wsl、WorkMac、测试服务器"
                      className={inputClass}
                    />
                    <span className="text-[11px] text-muted-foreground">
                      {editingDevice
                        ? "编辑时保持原名称以保留已存令牌；如需改名请先移除后重新添加"
                        : "用于界面筛选与工作区来源徽标，建议与对端设备名保持一致"}
                    </span>
                  </label>

                  <label className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-foreground">
                      远程节点地址 <span className="text-destructive">*</span>
                    </span>
                    <input
                      type="text"
spellCheck={false}
autoComplete="off"
                      disabled={busy || peerUrl.startsWith("ssh-tunnel://")}
                      value={peerUrl}
                      onChange={(e) => {
                        setPeerUrl(e.target.value);
                        setFormError(null);
                      }}
                      placeholder="http://127.0.0.1:3849"
                      className={`${inputClass} font-mono`}
                    />
                    {!peerUrl.startsWith("ssh-tunnel://") ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-muted-foreground">快捷填入：</span>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setPeerUrl("http://127.0.0.1:3849");
                            if (!editingDevice && !peerDevice.trim()) setPeerDevice("wsl");
                            setFormError(null);
                          }}
                          className="rounded border border-border/80 bg-card px-2 py-0.5 text-[11px] text-foreground hover:bg-secondary"
                        >
                          WSL2 本机转发 (:3849)
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setPeerUrl("http://192.168.1.100:3849");
                            setFormError(null);
                          }}
                          className="rounded border border-border/80 bg-card px-2 py-0.5 text-[11px] text-foreground hover:bg-secondary"
                        >
                          局域网 / Tailscale
                        </button>
                      </div>
                    ) : (
                      <span className="text-[11px] text-muted-foreground">
                        该设备通过内置 SSH 隧道连接；如需变更主机或端口，请用「SSH 一键部署」重新配置
                      </span>
                    )}
                    {urlWasAutoPrefixed ? (
                      <span className="text-[11px] text-primary">
                        保存时将自动补全为：<code className="font-mono">{normalizedPreview}</code>
                      </span>
                    ) : null}
                  </label>
                </div>

                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-foreground">
                    访问令牌（Token）
                    {editingDevice ? (
                      <span className="font-normal text-muted-foreground">（选填）</span>
                    ) : (
                      <span className="text-destructive"> *</span>
                    )}
                  </span>
                  <div className="flex items-center gap-2">
                    <input
                      type={showPeerToken ? "text" : "password"}
                      disabled={busy}
                      autoComplete="off"
spellCheck={false}
aria-label="远程节点访问令牌（Token）"
                      value={peerToken}
                      onChange={(e) => {
                        setPeerToken(e.target.value);
                        setFormError(null);
                      }}
                      placeholder={
                        editingDevice
                          ? "留空则保留原已保存令牌；如需更换请粘贴新令牌"
                          : "粘贴远程设备生成的访问令牌"
                      }
                      className={`${inputClass} flex-1 font-mono`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPeerToken((v) => !v)}
                      className="tp-tool-btn tp-tool-btn-surface h-8 shrink-0 px-3 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                    >
                      {showPeerToken ? "隐藏" : "显示"}
                    </button>
                  </div>
                </div>
              </div>
            ) : null}

            {formError ? (
              <div role="alert" className="mt-3 pt-2 text-xs text-destructive">
                {formError}
              </div>
            ) : null}

            {/* Action Bar */}
            <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border/50 pt-3">
              {composerMode === "ssh" && !editingDevice ? (
                <>
                  {provisionJob?.ok ? (
                    <button
                      type="button"
                      onClick={resetComposer}
                      className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground hover:opacity-90"
                    >
                      <IconCheck size={13} />
                      <span>完成</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busy || isDeploying || !sshHost.trim()}
                      onClick={() => void handleStartProvision()}
                      className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
                    >
                      <IconPlus size={13} />
                      <span>
                        {isDeploying
                          ? "正在连接并部署…"
                          : provisionJob?.ok === false
                            ? "重试自动部署"
                            : "开始连接并自动部署"}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={isDeploying}
                    onClick={resetComposer}
                    className="h-8 rounded-md px-2.5 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-40"
                  >
                    取消
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={
                      busy ||
                      (composerMode === "pair" && !editingDevice && !pairParsed) ||
                      !peerDevice.trim() ||
                      !peerUrl.trim()
                    }
                    onClick={() => void handleSavePeer(true)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
                  >
                    <IconCheck size={13} />
                    <span>{editingDevice ? "保存并测试连接" : "添加并测试连接"}</span>
                  </button>
                  <button
                    type="button"
                    disabled={
                      busy ||
                      (composerMode === "pair" && !editingDevice && !pairParsed) ||
                      !peerDevice.trim() ||
                      !peerUrl.trim()
                    }
                    onClick={() => void handleSavePeer(false)}
                    className="tp-tool-btn tp-tool-btn-surface h-8 px-3 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                  >
                    仅保存
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={resetComposer}
                    className="h-8 rounded-md px-2.5 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
                  >
                    取消
                  </button>
                </>
              )}
            </div>
          </div>
        ) : null}

        {/* Peer Cards List */}
        {peers.length > 0 ? (
          <div className="mt-4 divide-y divide-border/60 border-t border-border/60">
            {peers.map((p) => {
              const probe = peerProbes[p.device];
              const isConfirmingRemove = confirmRemoveDevice === p.device;
              const isPeerEnabled = p.enabled !== false;
              const isPeerUnreachable = Boolean(isPeerEnabled && p.unreachable);
              const isRetrying = Boolean(retryingPeers[p.device]);
              const visible = p.visible !== false;
              const tunnel = p.tunnel;
              const isThisUpgrading = inlineUpgradeJob?.device === p.device;
              const isThisQueued = upgradeQueue.some((q) => q.device === p.device);
              const upgradeSummary =
                isThisUpgrading && inlineUpgradeJob
                  ? summarizeUpgradeProgress(inlineUpgradeJob)
                  : null;
              const endpointText = tunnel
                ? `${tunnel.user ? `${tunnel.user}@` : ""}${tunnel.host}:${tunnel.port} → 127.0.0.1:${tunnel.remotePort}${tunnel.localUrl ? ` (本机转发 ${tunnel.localUrl})` : ""}`
                : p.baseUrl;
              return (
                <div
                  key={p.device}
                  className="py-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 flex-[1_1_15rem] items-start gap-3">
                    <span aria-hidden="true" className={`mt-1.5 size-2 shrink-0 rounded-full ${
                      !visible || !isPeerEnabled ? "bg-muted-foreground/50" : isPeerUnreachable
                        ? "bg-destructive" : p.summary?.status === "ok" ? "bg-success" : "bg-muted-foreground"
                    }`} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold text-foreground">{p.device}</span>
                        {!visible && <span className="t-caption">已隐藏</span>}
                        {!isPeerEnabled ? (
                          <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            已关闭连接
                          </span>
                        ) : isPeerUnreachable ? (
                          <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
                            暂时无法连接（已停止重试）
                          </span>
                        ) : tunnel ? (
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              tunnel.running
                                ? "bg-success/15 text-success"
                                : "bg-warning/15 text-warning"
                            }`}
                          >
                            {tunnel.running
                              ? "SSH 隧道 · 运行中"
                              : (p.retryCount ?? 0) > 0
                                ? `SSH 隧道 · 重连中 (${p.retryCount}/${p.maxRetries ?? 5})`
                                : "SSH 隧道 · 连接中"}
                          </span>
                        ) : (
                          <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            直连
                          </span>
                        )}
                        {p.hasToken ? (
                          <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                            已存令牌
                          </span>
                        ) : (
                          <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                            未配置令牌
                          </span>
                        )}
                        {isPeerEnabled && p.updateAvailable ? (
                          <span className="num rounded bg-warning/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-warning">
                            {p.remoteVersion
                              ? `v${p.remoteVersion}${localVersion ? ` → v${localVersion}` : " 可更新"}`
                              : `旧版${localVersion ? ` → v${localVersion}` : " 需更新"}`}
                          </span>
                        ) : p.remoteVersion ? (
                          <span className="num rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
                            v{p.remoteVersion}
                          </span>
                        ) : null}
                        {isPeerEnabled && p.summary?.status === "ok" ? (
                          <span
                            title={
                              p.summary.syncedAt
                                ? `最近同步时间：${new Date(p.summary.syncedAt).toLocaleString()}`
                                : undefined
                            }
                            className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary"
                          >
                            总览用量已汇总
                          </span>
                        ) : isPeerEnabled && p.summary?.status === "upgrade_required" ? (
                          <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                            需更新远端以同步总览
                          </span>
                        ) : null}
                        {isPeerEnabled && probe ? (
                          <span
                            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium ${
                              probe.state === "ok"
                                ? "bg-success/15 text-success"
                                : probe.state === "error"
                                  ? "bg-destructive/10 text-destructive"
                                  : "bg-secondary text-muted-foreground"
                            }`}
                          >
                            {probe.state === "testing"
                              ? "正在测试连通性…"
                              : probe.state === "ok"
                                ? `✓ ${probe.text}`
                                : `✕ ${probe.text}`}
                          </span>
                        ) : null}
                      </div>
                      <div
                        title={endpointText}
                        className="num mt-1 truncate font-mono text-[11px] text-muted-foreground"
                      >
                        {endpointText}
                      </div>
                      {!isPeerEnabled && (
                        <p className="t-caption">{visible ? "已停止连接和轮询，历史数据仍显示。可关闭右侧的显示开关隐藏历史。" : "已停止连接和轮询，历史数据已隐藏。"}</p>
                      )}
                      {isPeerEnabled && tunnel?.error && !tunnel.running ? (
                        <div role="alert" className="mt-0.5 truncate text-[11px] text-destructive" title={tunnel.error}>
                          隧道提示：{tunnel.error}
                        </div>
                      ) : null}
                      {isPeerEnabled && p.summary?.status === "upgrade_required" && p.summary.error ? (
                        <div className="mt-0.5 text-[11px] text-warning">
                          {p.summary.error}
                        </div>
                      ) : isPeerEnabled &&
                        (p.summary?.status === "error" || p.summary?.status === "unreachable") &&
                        p.summary.error ? (
                        <div role="alert" className="mt-0.5 truncate text-[11px] text-destructive" title={p.summary.error}>
                          连接提示：{p.summary.error}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex max-w-full flex-wrap items-center gap-1.5">
                    {!readOnly && isPeerEnabled && isPeerUnreachable ? (
                      <button
                        type="button"
                        disabled={busy || isRetrying}
                        onClick={() => void handleRetryPeer(p.device)}
                        className="inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground shadow-sm hover:opacity-90 disabled:opacity-45"
                      >
                        <IconRefresh size={11} className={isRetrying ? "icon-spin" : ""} />
                        <span>{isRetrying ? "正在重试…" : "重试连接"}</span>
                      </button>
                    ) : null}
                    {!readOnly && isPeerEnabled ? (
                      <button
                        type="button"
                        disabled={
                          busy ||
                          isDeploying ||
                          (isThisUpgrading && Boolean(inlineUpgradeJob?.running)) ||
                          isThisQueued
                        }
                        onClick={() => handleUpgradePeer(p)}
                        title={
                          p.wslUpgradeable
                            ? "经本地 WSL 管道免 SSH 直接热替换并重启服务端"
                            : p.sshTarget ?? p.tunnel
                              ? "后台无缝推送本机版本并重启远端服务"
                              : "通过 SSH 部署并升级此远端设备的 TokenPulse 服务"
                        }
                        className={
                          isThisUpgrading && inlineUpgradeJob?.running
                            ? "inline-flex h-7 items-center gap-1 rounded-md border border-primary/40 bg-primary/10 px-2.5 text-[11px] font-medium text-primary"
                            : p.updateAvailable
                              ? "inline-flex h-7 items-center gap-1 rounded-md bg-primary px-2.5 text-[11px] font-medium text-primary-foreground shadow-sm hover:opacity-90 disabled:opacity-45"
                              : "tp-tool-btn tp-tool-btn-surface inline-flex h-7 items-center gap-1 px-2.5 text-[11px] font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                        }
                      >
                        {isThisUpgrading && inlineUpgradeJob?.running ? (
                          <IconRefresh size={11} className="icon-spin" />
                        ) : (
                          <IconDownload size={11} />
                        )}
                        <span className="num">
                          {isThisUpgrading && inlineUpgradeJob?.running
                            ? "正在更新…"
                            : isThisQueued
                              ? "等待更新…"
                              : p.updateAvailable
                                ? localVersion
                                  ? `更新至 v${localVersion}`
                                  : "更新远端"
                                : "更新远端"}
                        </span>
                      </button>
                    ) : null}
                    {isPeerEnabled && !isPeerUnreachable ? (
                      <button
                        type="button"
                        disabled={busy || probe?.state === "testing"}
                        onClick={() => void handleProbePeer(p.device)}
                        className="tp-tool-btn tp-tool-btn-surface inline-flex h-7 items-center gap-1 px-2.5 text-[11px] font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                      >
                        <IconRefresh size={11} />
                        <span>测试连接</span>
                      </button>
                    ) : null}
                    {!readOnly ? (
                      <>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => openEditComposer(p)}
                          className="tp-tool-btn tp-tool-btn-surface inline-flex h-7 items-center gap-1 px-2.5 text-[11px] text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                        >
                          <IconEdit size={11} />
                          <span>编辑</span>
                        </button>
                        {isConfirmingRemove ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleRemovePeer(p.device)}
                              className="h-7 rounded-md bg-destructive px-2.5 text-[11px] font-medium text-destructive-foreground hover:opacity-90"
                            >
                              确认移除
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => setConfirmRemoveDevice(null)}
                              className="tp-tool-btn tp-tool-btn-surface h-7 px-2 text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmRemoveDevice(p.device)}
                            className="inline-flex h-7 items-center gap-1 rounded-[var(--control-radius)] px-2 text-[11px] text-destructive shadow-[inset_0_0_0_1px_hsl(var(--destructive)/0.35)] transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
                          >
                            <IconTrash size={11} />
                            <span>移除</span>
                          </button>
                        )}
                        <div className="ml-1 grid gap-2 border-l border-border/60 pl-3 text-xs [&_button]:before:inset-y-[-4px]">
                          <div className="flex items-center justify-between gap-2">
                            连接与同步
                            <Switch
                              aria-label={`${p.device} 连接与同步`}
                              disabled={busy || changingDevice || isDeploying || (isThisUpgrading && Boolean(inlineUpgradeJob?.running))}
                              checked={isPeerEnabled}
                              onCheckedChange={(enabled) => void changePeerState(p.device, { enabled })}
                            />
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            在各页面显示
                            <Switch
                              aria-label={`${p.device} 在各页面显示`}
                              disabled={busy || changingDevice}
                              checked={visible}
                              onCheckedChange={(visible) => void changePeerState(p.device, { visible })}
                            />
                          </div>
                        </div>
                      </>
                    ) : null}
                  </div>
                  </div>

                  {/* Inline per-device upgrade progress (modern updater UX; never reopens Add-Device form) */}
                  {isThisUpgrading && inlineUpgradeJob && upgradeSummary ? (
                  <div className="num mt-3 border-t border-border/50 pt-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2" aria-live="polite">
                        <div className="flex min-w-0 items-center gap-2">
                          {inlineUpgradeJob.running ? (
                            <IconRefresh size={12} className="icon-spin shrink-0 text-primary" />
                          ) : inlineUpgradeJob.ok ? (
                            <IconCheck size={12} className="shrink-0 text-success" />
                          ) : (
                            <IconClose size={12} className="shrink-0 text-destructive" />
                          )}
                          <span
                            className={`truncate font-medium ${
                              inlineUpgradeJob.ok === false
                                ? "text-destructive"
                                : inlineUpgradeJob.ok
                                  ? "text-success"
                                  : "text-foreground"
                            }`}
                          >
                            {upgradeSummary.phaseLabel}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          {inlineUpgradeJob.running ? (
                            <span className="num text-[11px] text-primary">
                              {upgradeSummary.percent}%
                            </span>
                          ) : null}
                          {inlineUpgradeJob.logs.length > 0 ? (
                            <button
                              type="button"
                              aria-expanded={showUpgradeLogs}
                              onClick={() => setShowUpgradeLogs((v) => !v)}
                              className="text-[11px] text-muted-foreground hover:text-foreground hover:underline"
                            >
                              {showUpgradeLogs
                                ? "收起日志"
                                : `查看日志 (${inlineUpgradeJob.logs.length})`}
                            </button>
                          ) : null}
                          {!inlineUpgradeJob.running && inlineUpgradeJob.ok === false ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleUpgradePeer(p)}
                              className="rounded border border-primary/40 bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/20"
                            >
                              重试更新
                            </button>
                          ) : null}
                          {!inlineUpgradeJob.running ? (
                            <button
                              type="button"
                              aria-label="关闭更新提示"
                              onClick={() => {
                                persistedUpgradeBatch.dismissedUpdatedAt =
                                  inlineUpgradeJob.updatedAt || null;
                                persistedUpgradeBatch.activeJob = null;
                                setInlineUpgradeJob(null);
                              }}
                              className="text-muted-foreground hover:text-foreground"
                            >
                              <IconClose size={12} />
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {/* Slim progress bar */}
                      <div
                      role="progressbar"
                      aria-label={`${p.device} 远程服务更新进度`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={upgradeSummary.percent}
                      aria-valuetext={`${upgradeSummary.percent}% · ${upgradeSummary.phaseLabel}`}
                      className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--well-sub)]"
                    >
                        <div
                          className={`h-full rounded-full transition-[width] duration-300 ${
                            inlineUpgradeJob.ok === false
                              ? "bg-destructive"
                              : inlineUpgradeJob.ok
                                ? "bg-success"
                                : "bg-primary"
                          }`}
                          style={{ width: `${upgradeSummary.percent}%` }}
                        />
                      </div>

                      {showUpgradeLogs && inlineUpgradeJob.logs.length > 0 ? (
                        <pre className="mt-2 max-h-36 overflow-auto font-mono text-[10px] leading-relaxed text-muted-foreground">
                          {inlineUpgradeJob.logs.join("\n")}
                        </pre>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : !composerOpen ? (
          <div className="mt-4 border-t border-border/60 py-6 text-center">
            <div className="text-xs font-medium text-foreground">暂未添加远程设备</div>
            <p className="mx-auto mt-1 max-w-md text-[11px] leading-relaxed text-muted-foreground">
              直接填写 SSH 连接信息即可自动在远程 Linux 主机免 sudo 安装并启动服务；也支持通过配对码或手动地址连接已安装设备。
            </p>
            {!readOnly ? (
              <div className="mt-3 flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  onClick={() => openAddComposer("ssh")}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90"
                >
                  <IconPlus size={13} />
                  <span>SSH 一键部署并连接</span>
                </button>
                <button
                  type="button"
                  onClick={() => openAddComposer("pair")}
                  className="tp-tool-btn tp-tool-btn-surface h-8 px-3 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  粘贴配对码
                </button>
                <button
                  type="button"
                  onClick={() => openAddComposer("manual")}
                  className="tp-tool-btn tp-tool-btn-surface h-8 px-3 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  手动填写
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {status?.otherDevices?.length ? (
        <section className="tp-well divide-y divide-border/50 px-4">
          <h2 className="t-set-group py-3">其他设备与历史数据</h2>
          {status.otherDevices.map(({ device, label, visible }) => (
            <div key={device} className="flex items-center justify-between gap-3 py-3 text-sm">
              <span className="truncate">{label}</span>
              <div className="flex shrink-0 items-center gap-2 text-xs">
                在各页面显示
                <Switch
                  aria-label={`${label} 在各页面显示`}
                  checked={visible}
                  disabled={readOnly || busy || changingDevice}
                  onCheckedChange={(visible) => void changePeerState(device, { visible })}
                />
              </div>
            </div>
          ))}
        </section>
      ) : null}

      {/* Card 2: Expose THIS machine as a read-only node */}
      <section className="tp-well p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="t-set-group">共享本机给其他设备</h2>
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  status?.running
                    ? "bg-success/15 text-success"
                    : "bg-secondary text-muted-foreground"
                }`}
              >
                {status?.running ? `运行中 · ${status.listenAddr}` : "已关闭"}
              </span>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              仅当你希望<strong>其他设备</strong>来查看<strong>这台电脑</strong>的实时额度与只读会话时才需要开启；如果只是本机去连接 WSL 或服务器，保持关闭即可。
            </p>
          </div>
          <Switch
            disabled={readOnly || busy}
            checked={shareEnabled}
            onCheckedChange={(next) => {
              if (!next) setRevealedToken(null);
              setShareEnabled(next);
              if (next && (!portInput || portInput === "0")) {
                setPortInput("3849");
              }
              if (!next && status?.enabled) {
                void handleSaveNode(false);
              }
            }}
            aria-label="允许其他设备只读访问本机"
          />
        </div>

        {status?.error ? (
          <div role="alert" className="mt-3 pt-2 text-xs text-destructive">
            本机共享服务异常：{formatRemoteError(status.error)}
          </div>
        ) : null}

        {shareEnabled || status?.running ? (
          <div className="mt-4 space-y-4 border-t border-border/60 pt-4">
            <div className="space-y-2">
              <span className="block text-xs font-medium text-foreground">监听范围</span>
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    { id: "loopback", label: "仅本机 / WSL 转发 (127.0.0.1)", host: "127.0.0.1" },
                    { id: "lan", label: "局域网 / Tailscale (0.0.0.0)", host: "0.0.0.0" },
                    { id: "custom", label: "自定义监听 IP", host: bindHost },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
aria-pressed={listenMode === opt.id}
                    type="button"
                    disabled={readOnly || busy}
                    onClick={() => {
                      setListenMode(opt.id);
                      if (opt.id !== "custom") setBindHost(opt.host);
                    }}
                    className={`h-8 rounded-md border px-3 text-xs font-medium transition-colors ${
                      listenMode === opt.id
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border/80 bg-background text-muted-foreground hover:bg-secondary hover:text-foreground"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              {listenMode === "custom" ? (
                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-muted-foreground">监听地址</span>
                  <input
                    type="text"
spellCheck={false}
autoComplete="off"
                    disabled={readOnly || busy}
                    value={bindHost}
                    onChange={(e) => setBindHost(e.target.value)}
                    placeholder="127.0.0.1"
                    className={`${inputClass} font-mono`}
                  />
                </label>
              ) : null}
              <label className="flex flex-col gap-1">
                <span className="text-[11px] font-medium text-muted-foreground">监听端口（推荐 3849）</span>
                <input
                  type="number"
spellCheck={false}
autoComplete="off"
                  min={0}
                  max={65535}
                  disabled={readOnly || busy}
id="remote-listen-port"
                  value={portInput}
                  onChange={(e) => setPortInput(e.target.value)}
                  className={`${inputClass} font-mono`}
                />
              </label>
              <label className={`flex flex-col gap-1 ${listenMode === "custom" ? "" : "sm:col-span-2"}`}>
                <span className="text-[11px] font-medium text-muted-foreground">
                  外部访问地址（可选，写入配对码供其他设备直连）
                </span>
                <input
                  type="text"
spellCheck={false}
autoComplete="off"
                  disabled={readOnly || busy}
                  value={advertiseUrl}
                  onChange={(e) => setAdvertiseUrl(e.target.value)}
                  placeholder="例如：http://100.x.y.z:3849（留空默认使用本机监听地址）"
                  className={`${inputClass} font-mono`}
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                disabled={readOnly || busy}
                onClick={() => void handleSaveNode(true)}
                className="h-8 rounded-md bg-primary px-3.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
              >
                ① 保存并启动本机服务
              </button>
              <button
                type="button"
                disabled={readOnly || busy}
                onClick={() => void handleRotateToken()}
                className="tp-tool-btn tp-tool-btn-surface h-8 px-3 text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-45"
              >
                {status?.hasToken ? "② 轮换配对令牌（吊销旧令牌）" : "② 生成配对令牌"}
              </button>
            </div>

            {revealedToken ? (
              <div className="space-y-2 border-t border-border/60 pt-3">
                <div aria-live="polite" className="text-xs font-medium text-warning">
                  ③ 配对凭证已生成（仅本次显示，刷新页面后隐藏）
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-foreground">
                    {revealedToken}
                  </code>
                  <button
                    type="button"
                    onClick={handleCopyPairCode}
                    className="h-8 shrink-0 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90"
                  >
                    {tokenCopied === "pair" ? "✓ 已复制配对码" : "一键复制配对码"}
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(revealedToken);
                        setTokenCopied("token");
                        window.setTimeout(() => setTokenCopied(null), 1800);
                      } catch {
                        setNotice({ kind: "error", text: "复制令牌失败，请手动选中复制" });
                      }
                    }}
                    className="tp-tool-btn tp-tool-btn-surface h-8 shrink-0 px-2.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    {tokenCopied === "token" ? "✓ 已复制" : "仅复制令牌"}
                  </button>
                </div>
                <button type="button" className="text-xs text-primary" onClick={() => setRevealedToken(null)}>
                  隐藏并清除令牌
                </button>
                <p className="text-[11px] text-muted-foreground">
                  推荐点击「一键复制配对码」，直接粘贴到另一台设备的「添加远程设备 → 粘贴配对码」中即可完成配对。
                </p>
              </div>
            ) : status?.hasToken ? (
              <p className="text-[11px] text-muted-foreground">
                本机已配置访问令牌（出于安全不回显明文）；如需将本机配对到新设备，点击「轮换配对令牌」即可生成新的配对码。
              </p>
            ) : null}

            <div className="border-t border-border/60 pt-3 text-[11px] text-muted-foreground">
              安全保障：独立监听端口、常量时间令牌校验、严格只读 GET 白名单（仅开放会话预览、实时额度与脱敏扩展清单，无任何远程写接口）。
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
