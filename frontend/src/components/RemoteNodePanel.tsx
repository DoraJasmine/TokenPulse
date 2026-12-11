import { useCallback, useEffect, useState } from "react";
import { fetchJson } from "../lib/api";
import { Switch } from "./Switch";
import { IconClose } from "./Icons";

const REMOTE_ERROR_LABELS: Record<string, string> = {
  remote_bind_failed: "端口绑定失败，请确认端口未被占用且监听地址合法",
  missing_remote_token: "尚未生成配对令牌，请先点击「生成配对令牌」",
  remote_rng_failed: "系统随机数生成器不可用，无法启动远端节点",
  read_only: "当前为只读模式，不允许修改远端节点配置",
  invalid_peer_url: "对端地址无效，必须以 http:// 或 https:// 开头",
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

interface RemotePeerInfo {
  device: string;
  baseUrl: string;
  hasToken: boolean;
}

interface RemoteNodeStatus {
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
  peers: RemotePeerInfo[];
}

export function RemoteNodePanel({
  readOnly,
  deviceName,
}: {
  readOnly: boolean;
  deviceName?: string;
}) {
  const [status, setStatus] = useState<RemoteNodeStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [allowRemoteRead, setAllowRemoteRead] = useState(false);
  const [bindHost, setBindHost] = useState("127.0.0.1");
  const [portInput, setPortInput] = useState("0");
  const [advertiseUrl, setAdvertiseUrl] = useState("");
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [peerDevice, setPeerDevice] = useState("");
  const [peerUrl, setPeerUrl] = useState("");
  const [peerToken, setPeerToken] = useState("");
  const [pairCodeInput, setPairCodeInput] = useState("");
  const [peerTestResult, setPeerTestResult] = useState<Record<string, string>>({});

  const load = useCallback((signal?: AbortSignal) => {
    setLoadError(null);
    fetchJson<RemoteNodeStatus>("/api/remote-node", { signal })
      .then((res) => {
        if (signal?.aborted) return;
        setStatus(res);
        setEnabled(res.enabled);
        setAllowRemoteRead(res.allowRemoteRead);
        setBindHost(res.bindHost || "127.0.0.1");
        setPortInput(String(res.port ?? 0));
        setAdvertiseUrl(res.advertiseUrl || "");
      })
      .catch((err: unknown) => {
        if (!signal?.aborted) {
          setLoadError(err instanceof Error ? formatRemoteError(err.message) : "加载远端节点状态失败");
        }
      });
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const handleSaveNode = async () => {
    const parsedPort = Number(portInput);
    if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
      setNotice({ kind: "error", text: "监听端口必须为 0 ~ 65535 的整数（0 表示系统随机分配）" });
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const next = await fetchJson<RemoteNodeStatus>("/api/remote-node/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled,
          allowRemoteRead,
          bindHost: bindHost.trim() || "127.0.0.1",
          port: parsedPort,
          advertiseUrl: advertiseUrl.trim(),
        }),
      });
      setStatus(next);
      if (next.error) {
        setNotice({
          kind: "error",
          text: `配置已保存，但节点未能启动：${formatRemoteError(next.error)}`,
        });
      } else {
        setNotice({
          kind: "ok",
          text: next.running
            ? `RemoteNode 已启动（只读）：${next.listenUrl}`
            : enabled && !allowRemoteRead
              ? "配置已保存，但尚未勾选「允许授权对端只读访问」，节点保持关闭"
              : "RemoteNode 配置已保存（当前处于关闭状态）",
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
    setBusy(true);
    setNotice(null);
    try {
      const res = await fetchJson<{ ok: boolean; token: string; status: RemoteNodeStatus }>(
        "/api/remote-node/rotate-token",
        { method: "POST" },
      );
      setRevealedToken(res.token);
      setStatus(res.status);
      setNotice({
        kind: "ok",
        text: "已生成新配对令牌并立即吊销旧令牌。此令牌仅显示一次，请妥善复制。",
      });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `轮换令牌失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCopyPairCode = () => {
    if (!revealedToken) return;
    const baseUrl = advertiseUrl.trim() || status?.listenUrl || "";
    const label = (deviceName ?? "").trim() || "tokenpulse-node";
    const payload = JSON.stringify({
      device: label,
      baseUrl,
      token: revealedToken,
    });
    const encoded = `dora-pair:${encodeBase64Utf8(payload)}`;
    navigator.clipboard
      ?.writeText(encoded)
      .then(() => {
        setNotice({
          kind: "ok",
          text: `已复制配对码（设备名：${label}），请在目标设备的「粘贴配对码」框中导入`,
        });
      })
      .catch(() => {
        setNotice({ kind: "error", text: "复制失败，请手动复制上方令牌" });
      });
  };

  const handleImportPairCode = (raw: string) => {
    setPairCodeInput(raw);
    const trimmed = raw.trim();
    if (!trimmed.startsWith("dora-pair:")) return;
    try {
      const b64 = trimmed.slice("dora-pair:".length).trim();
      const jsonStr = decodeBase64Utf8(b64);
      const parsed = JSON.parse(jsonStr) as {
        device?: string;
        baseUrl?: string;
        token?: string;
      };
      if (parsed.device) setPeerDevice(parsed.device);
      if (parsed.baseUrl) setPeerUrl(parsed.baseUrl);
      if (parsed.token) setPeerToken(parsed.token);
      setPairCodeInput("");
      setNotice({ kind: "ok", text: "已解析配对码，请核对设备名与地址后点击“添加对端”" });
    } catch {
      setNotice({ kind: "error", text: "配对码格式无效，请检查是否完整复制" });
    }
  };

  const handleAddPeer = async () => {
    if (!peerDevice.trim() || !peerUrl.trim() || !status) return;
    setBusy(true);
    setNotice(null);
    try {
      const nextList = [
        ...status.peers
          .filter((p) => p.device !== peerDevice.trim())
          .map((p) => ({ device: p.device, baseUrl: p.baseUrl })),
        {
          device: peerDevice.trim(),
          baseUrl: peerUrl.trim(),
          token: peerToken.trim() || undefined,
        },
      ];
      const next = await fetchJson<RemoteNodeStatus>("/api/remote-node/peers", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ peers: nextList }),
      });
      setStatus(next);
      setPeerDevice("");
      setPeerUrl("");
      setPeerToken("");
      setNotice({ kind: "ok", text: "已保存远端只读对端节点" });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `保存对端失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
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
        .map((p) => ({ device: p.device, baseUrl: p.baseUrl }));
      const next = await fetchJson<RemoteNodeStatus>("/api/remote-node/peers", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ peers: nextList }),
      });
      setStatus(next);
      setNotice({ kind: "ok", text: `已移除远端对端「${device}」` });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `移除对端失败：${err instanceof Error ? formatRemoteError(err.message) : "未知错误"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleProbePeer = async (device: string) => {
    setPeerTestResult((prev) => ({ ...prev, [device]: "探测中..." }));
    try {
      const res = await fetchJson<{ total?: number }>(
        `/api/remote-node/peer/${encodeURIComponent(device)}/sessions?limit=1`,
      );
      setPeerTestResult((prev) => ({
        ...prev,
        [device]: `✓ 连通（对端共 ${res.total ?? 0} 个会话）`,
      }));
    } catch (err: unknown) {
      setPeerTestResult((prev) => ({
        ...prev,
        [device]: `✕ ${err instanceof Error ? err.message : "连接失败"}`,
      }));
    }
  };

  const inputClass =
    "h-8 rounded-md border border-border/80 bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary disabled:opacity-50";

  return (
    <section className="space-y-4 rounded-lg border border-border bg-card p-5 text-xs shadow-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-foreground">跨端只读互访（RemoteNode，默认关闭）</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            独立监听端口与生命周期，采用常量时间令牌校验与严格 GET 白名单（仅会话预览与脱敏扩展，无任何远程写接口）
          </p>
        </div>
        <span
          className={`rounded px-2 py-0.5 text-[11px] font-medium ${
            status?.running ? "bg-success/15 text-success" : "bg-secondary text-muted-foreground"
          }`}
        >
          {status?.running ? `运行中 · ${status.listenAddr}` : "未启动"}
        </span>
      </div>

      {loadError ? (
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {loadError}
        </div>
      ) : null}

      {status?.error ? (
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          节点状态异常：{formatRemoteError(status.error)}
        </div>
      ) : null}

      {notice ? (
        <div
          role={notice.kind === "error" ? "alert" : "status"}
          className={`flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs ${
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

      <div className="space-y-3 border-t border-border/60 pt-3">
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <div className="text-xs font-medium text-foreground">启用独立 RemoteNode 服务</div>
            <div className="text-[11px] text-muted-foreground">开启独立端口以响应授权对端的只读请求</div>
          </div>
          <Switch
            disabled={readOnly || busy}
            checked={enabled}
            onCheckedChange={setEnabled}
            aria-label="启用独立 RemoteNode 服务"
          />
        </div>
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <div className="text-xs font-medium text-foreground">允许授权对端只读访问会话与脱敏扩展</div>
            <div className="text-[11px] text-muted-foreground">仅开放 GET 白名单，严禁远程修改本机文件</div>
          </div>
          <Switch
            disabled={readOnly || busy}
            checked={allowRemoteRead}
            onCheckedChange={setAllowRemoteRead}
            aria-label="允许授权对端只读访问"
          />
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">

        <label className="flex flex-col gap-1">
          <span className="text-muted-foreground">监听地址（默认 127.0.0.1）</span>
          <input
            type="text"
            disabled={readOnly || busy}
            value={bindHost}
            onChange={(e) => setBindHost(e.target.value)}
            className={inputClass}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-muted-foreground">监听端口（0 为系统随机端口）</span>
          <input
            type="number"
            min={0}
            max={65535}
            disabled={readOnly || busy}
            value={portInput}
            onChange={(e) => setPortInput(e.target.value)}
            className={inputClass}
          />
        </label>
        <label className="flex flex-col gap-1 sm:col-span-2">
          <span className="text-muted-foreground">可选广播地址（如 Tailscale/局域网 URL，不带令牌）</span>
          <input
            type="text"
            disabled={readOnly || busy}
            value={advertiseUrl}
            onChange={(e) => setAdvertiseUrl(e.target.value)}
            placeholder="http://100.x.y.z:4100"
            className={inputClass}
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={readOnly || busy}
          onClick={handleSaveNode}
          className="h-8 rounded-md bg-primary px-3 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
        >
          保存并应用 RemoteNode
        </button>
        <button
          type="button"
          disabled={readOnly || busy}
          onClick={handleRotateToken}
          className="h-8 rounded-md border border-border/80 bg-card px-3 text-foreground hover:bg-secondary disabled:opacity-45"
        >
          {status?.hasToken ? "轮换配对令牌（立即吊销旧令牌）" : "生成配对令牌"}
        </button>
      </div>

      {revealedToken ? (
        <div className="rounded-md border border-warning/40 bg-warning/10 p-3">
          <div className="font-medium text-foreground">新配对令牌（仅展示这一次，刷新后隐藏）：</div>
          <div className="mt-1 flex items-center gap-2">
            <code className="flex-1 break-all rounded bg-background/80 px-2 py-1 font-mono text-[11px] text-foreground">
              {revealedToken}
            </code>
            <button
              type="button"
              onClick={() => {
                navigator.clipboard
                  ?.writeText(revealedToken)
                  .then(() => {
                    setTokenCopied(true);
                    window.setTimeout(() => setTokenCopied(false), 1800);
                  })
                  .catch(() => {
                    setNotice({ kind: "error", text: "复制令牌失败，请手动选中复制" });
                  });
              }}
              className="h-7 shrink-0 rounded border border-border bg-card px-2 text-xs text-foreground hover:bg-secondary"
            >
              {tokenCopied ? "已复制" : "复制令牌"}
            </button>
            <button
              type="button"
              onClick={handleCopyPairCode}
              className="h-7 shrink-0 rounded bg-primary px-2.5 text-xs font-medium text-primary-foreground hover:opacity-90"
            >
              复制配对码
            </button>
          </div>
        </div>
      ) : null}

      <div className="space-y-2 border-t border-border/60 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="t-label">已配对的远端只读对端（{status?.peers.length ?? 0}）</h3>
          <input
            type="text"
            aria-label="粘贴对端配对码"
            disabled={readOnly || busy}
            value={pairCodeInput}
            onChange={(e) => handleImportPairCode(e.target.value)}
            placeholder="粘贴对端配对码 (dora-pair:...) 自动填充"
            className={`${inputClass} w-64`}
          />
        </div>
        <div className="grid gap-2 sm:grid-cols-[1fr_1.4fr_1.2fr_auto]">
          <input
            type="text"
            aria-label="对端设备名"
            disabled={readOnly || busy}
            value={peerDevice}
            onChange={(e) => setPeerDevice(e.target.value)}
            placeholder="设备名（如 WorkMac）"
            className={inputClass}
          />
          <input
            type="text"
            aria-label="对端节点地址"
            disabled={readOnly || busy}
            value={peerUrl}
            onChange={(e) => setPeerUrl(e.target.value)}
            placeholder="http://100.x.y.z:4100"
            className={inputClass}
          />
          <input
            type="password"
            aria-label="对端配对令牌"
            disabled={readOnly || busy}
            value={peerToken}
            onChange={(e) => setPeerToken(e.target.value)}
            placeholder="配对令牌（不回显）"
            className={inputClass}
          />
          <button
            type="button"
            disabled={readOnly || busy || !peerDevice.trim() || !peerUrl.trim()}
            onClick={handleAddPeer}
            className="h-8 rounded-md border border-border bg-card px-3 text-foreground hover:bg-secondary disabled:opacity-45"
          >
            添加对端
          </button>
        </div>

        {(status?.peers.length ?? 0) > 0 ? (
          <ul className="divide-y divide-border/50">
            {status?.peers.map((p) => (
              <li key={p.device} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="min-w-0">
                  <span className="font-medium text-foreground">{p.device}</span>
                  <span className="ml-2 font-mono text-[11px] text-muted-foreground">{p.baseUrl}</span>
                  {p.hasToken ? (
                    <span className="ml-2 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      已存令牌
                    </span>
                  ) : null}
                  {peerTestResult[p.device] ? (
                    <span className="ml-2 text-[11px] text-muted-foreground">
                      {peerTestResult[p.device]}
                    </span>
                  ) : null}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => handleProbePeer(p.device)}
                    className="rounded border border-border px-2 py-0.5 text-[11px] text-foreground hover:bg-secondary"
                  >
                    只读连通测试
                  </button>
                  {!readOnly ? (
                    <button
                      type="button"
                      onClick={() => handleRemovePeer(p.device)}
                      className="rounded border border-destructive/40 px-2 py-0.5 text-[11px] text-destructive hover:bg-destructive/15"
                    >
                      移除
                    </button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}
