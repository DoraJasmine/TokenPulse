import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Archive,
  ArrowDown,
  ArrowDownWideNarrow,
  ArrowLeft,
  ArrowUpNarrowWide,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Folder,
  PanelRight,
  RefreshCw,
  RotateCcw,
  X,
} from "lucide-react";
import { FolderOpen, Search, Trash2 } from "@/components/icons";
import { MarkdownBody, highlightText } from "@/components/MarkdownBody";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorBar } from "@/components/ui/error-bar";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ProviderMark } from "@/components/usage/ProviderMark";
import {
  archiveSession,
  deleteSession,
  fetchSessionPeers,
  fetchSessionPreview,
  fetchSessions,
  fetchSessionSources,
  unarchiveSession,
} from "@/lib/backend";
import { isToolHidden } from "@/lib/tool-visibility";
import { fmtInt, fmtTokensCompact } from "@/format";
import { cn } from "@/lib/utils";

function formatWhen(iso, locale) {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  try {
    return new Date(ms).toLocaleString(locale === "zh" || locale === "zh-CN" ? "zh-CN" : "en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

function formatRelative(iso, locale) {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  const isZh = locale === "zh" || locale === "zh-CN";
  if (diffSec < 60) return isZh ? "刚刚" : "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return isZh ? `${diffMin} 分钟前` : `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return isZh ? `${diffHr} 小时前` : `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return isZh ? `${diffDay} 天前` : `${diffDay}d ago`;
  try {
    return new Date(ms).toLocaleDateString(isZh ? "zh-CN" : "en-US", {
      month: "short",
      day: "numeric",
    });
  } catch {
    return iso;
  }
}

function projectBaseName(p, fallback) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  if (!s) return fallback;
  const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  if (idx >= 0 && idx < s.length - 1) return s.slice(idx + 1);
  return s;
}

function resumeCommandFor(row) {
  if (!row?.id) return "";
  if (row.tool === "kimi-code") return `kimi --session ${row.id}`;
  if (row.tool === "claude-code") return `claude --resume ${row.id}`;
  if (row.tool === "codex") return `codex resume ${row.id}`;
  if (row.tool === "omp") return `omp --resume ${row.id}`;
  if (row.tool === "antigravity") return `agy --resume ${row.id}`;
  if (row.tool === "dsh") return `dsh --resume ${row.id}`;
  return row.id;
}

function tokenBreakdownTitle(tok, t, locale) {
  if (!tok || !(tok.total > 0)) return "";
  return t("sessionsTokensBreakdown")
    .replace("{i}", fmtInt(tok.input || 0, locale))
    .replace("{o}", fmtInt(tok.output || 0, locale))
    .replace("{cr}", fmtInt(tok.cacheRead || 0, locale))
    .replace("{cc}", fmtInt(tok.cacheWrite || 0, locale));
}

function readDetailQuery() {
  if (typeof window === "undefined") return null;
  const p = window.location.pathname || "";
  if (!p.startsWith("/sessions/detail")) return null;
  const qs = new URLSearchParams(window.location.search || "");
  const id = qs.get("id");
  const tool = qs.get("tool");
  if (!id || !tool) return null;
  return {
    id,
    tool,
    workspaceId: qs.get("workspace") || "",
    status: qs.get("status") || "active",
    device: qs.get("device") || "local",
    sourcePath: qs.get("sourcePath") || null,
    title: qs.get("title") || id,
    projectPath: qs.get("projectPath") || null,
  };
}

function writeDetailUrl(row, device) {
  if (typeof window === "undefined") return;
  const qs = new URLSearchParams();
  qs.set("tool", row.tool);
  qs.set("id", row.id);
  if (row.workspaceId) qs.set("workspace", row.workspaceId);
  if (row.status) qs.set("status", row.status);
  if (device && device !== "local") qs.set("device", device);
  if (row.sourcePath) qs.set("sourcePath", row.sourcePath);
  if (row.title) qs.set("title", row.title);
  if (row.projectPath) qs.set("projectPath", row.projectPath);
  window.history.replaceState({}, "", `/sessions/detail?${qs.toString()}`);
}

/**
 * CC Switch-style multi-device Session manager:
 * Device first -> Tool (with session counts) -> Status -> Search -> By time / By project.
 * Detail route keeps strictly plain-text redacted preview + Conversation outline sidebar.
 */
export default function SessionsPage({ t, locale, settings, onBackToList, onOpenSettings }) {
  const hiddenTools = settings?.dashboard?.hiddenTools || [];
  const initialDetail = useMemo(() => readDetailQuery(), []);
  const [view, setView] = useState(initialDetail ? "detail" : "list");
  const [detailRow, setDetailRow] = useState(initialDetail);
  const [sources, setSources] = useState([]);
  const [peers, setPeers] = useState([]);
  const [workspaces, setWorkspaces] = useState([]);
  const [device, setDevice] = useState(initialDetail?.device || "local");
  const [tool, setTool] = useState("all");
  const [status, setStatus] = useState("active");
  const [sortBy, setSortBy] = useState("updatedAt"); // 'updatedAt' | 'createdAt' | 'tokens'
  const [sortDir, setSortDir] = useState("desc"); // 'desc' | 'asc'
  const [viewMode, setViewMode] = useState("project"); // 'project' | 'time'
  const [expandedGroups, setExpandedGroups] = useState(() => new Set());
  const [query, setQuery] = useState("");
  const [sessions, setSessions] = useState([]);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [error, setError] = useState(null);
  const [showToc, setShowToc] = useState(true);
  const [msgFilter, setMsgFilter] = useState("all"); // 'all' | 'user'
  const [renderMode, setRenderMode] = useState("markdown"); // 'markdown' | 'raw'
  const [detailQuery, setDetailQuery] = useState("");
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [copiedResume, setCopiedResume] = useState(false);

  const streamRef = useRef(null);
  const msgRefs = useRef(new Map());

  const visibilityDevice = device === "local" ? "local" : device;
  const selectedPeerMeta = useMemo(
    () => (device === "local" ? null : peers.find((p) => p.device === device) || null),
    [device, peers]
  );
  const peerNeedsLive = Boolean(
    device !== "local" && selectedPeerMeta && !selectedPeerMeta.hasLive && !selectedPeerMeta.baseUrl
  );

  const reload = useCallback(async (forceRefresh = false) => {
    setBusy(true);
    setError(null);
    try {
      const refresh = Boolean(forceRefresh);
      if (device === "local") {
        const [src, peerPayload, list] = await Promise.all([
          fetchSessionSources(refresh).catch(() => ({ sources: [] })),
          fetchSessionPeers(refresh).catch(() => ({ peers: [] })),
          fetchSessions(null, status, null, null, "local", refresh),
        ]);
        setPeers(peerPayload.peers || []);
        setSources(list.sources || src.sources || []);
        setWorkspaces(list.workspaces || []);
        setSessions(list.sessions || []);
        return;
      }

      const [src, peerPayload] = await Promise.all([
        fetchSessionSources(refresh).catch(() => ({ sources: [] })),
        fetchSessionPeers(refresh).catch(() => ({ peers: [] })),
      ]);
      const peerList = peerPayload.peers || [];
      setPeers(peerList);

      const peerMeta = peerList.find((p) => p.device === device);
      if (peerMeta && !peerMeta.hasLive && !peerMeta.baseUrl) {
        setSources(src.sources || []);
        setWorkspaces([]);
        setSessions([]);
        return;
      }

      const list = await fetchSessions(null, status, null, null, device, refresh);
      setSources(list.sources || src.sources || []);
      setWorkspaces(list.workspaces || []);
      setSessions(list.sessions || []);
    } catch (e) {
      setError(e?.message || String(e));
      setSessions([]);
      setWorkspaces([]);
    } finally {
      setBusy(false);
    }
  }, [status, device]);

  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useQuery({
    queryKey: ["sessions", device, status],
    enabled: view === "list",
    queryFn: () => reloadRef.current(false),
  });

  const visibleSources = useMemo(
    () => (sources || []).filter((s) => s?.id && !isToolHidden(hiddenTools, visibilityDevice, s.id)),
    [sources, hiddenTools, visibilityDevice]
  );

  useEffect(() => {
    if (tool !== "all" && isToolHidden(hiddenTools, visibilityDevice, tool)) {
      setTool("all");
    }
  }, [tool, hiddenTools, visibilityDevice]);

  const visibleSessions = useMemo(
    () => sessions.filter((s) => !isToolHidden(hiddenTools, visibilityDevice, s.tool)),
    [sessions, hiddenTools, visibilityDevice]
  );

  const countsByTool = useMemo(() => {
    const map = {};
    for (const s of visibleSessions) {
      map[s.tool] = (map[s.tool] || 0) + 1;
    }
    return map;
  }, [visibleSessions]);

  const workspaceLookup = useMemo(() => {
    const map = new Map();
    for (const w of workspaces || []) {
      map.set(`${w.tool || ""}:${w.id}`, w);
    }
    return map;
  }, [workspaces]);

  const filtersNarrowed = query.trim() !== "" || tool !== "all" || status !== "active";
  const clearAllFilters = () => {
    setQuery("");
    setTool("all");
    setStatus("active");
  };

  const filteredSessions = useMemo(() => {
    let rows = visibleSessions;
    if (tool !== "all") {
      rows = rows.filter((s) => s.tool === tool);
    }
    const q = query.trim().toLowerCase();
    if (q) {
      rows = rows.filter((s) => {
        const ws = workspaceLookup.get(`${s.tool || ""}:${s.workspaceId || ""}`);
        const hay = `${s.title || ""} ${s.id} ${s.projectPath || ""} ${ws?.name || ""} ${s.tool || ""}`.toLowerCase();
        return hay.includes(q);
      });
    }
    const dir = sortDir === "asc" ? 1 : -1;
    const metric = (row) => {
      if (sortBy === "tokens") return Number(row.tokens?.total || 0);
      if (sortBy === "createdAt") return Date.parse(row.createdAt || row.updatedAt || 0) || 0;
      return Date.parse(row.updatedAt || row.createdAt || 0) || 0;
    };
    return [...rows].sort((a, b) => {
      const diff = metric(a) - metric(b);
      if (diff !== 0) return diff * dir;
      const aUpdated = Date.parse(a.updatedAt || a.createdAt || 0) || 0;
      const bUpdated = Date.parse(b.updatedAt || b.createdAt || 0) || 0;
      if (bUpdated !== aUpdated) return bUpdated - aUpdated;
      return String(a.id || "").localeCompare(String(b.id || ""));
    });
  }, [visibleSessions, tool, query, workspaceLookup, sortBy, sortDir]);

  const projectGroups = useMemo(() => {
    const groups = new Map();
    for (const row of filteredSessions) {
      const ws = workspaceLookup.get(`${row.tool || ""}:${row.workspaceId || ""}`);
      const rawPath = row.projectPath || ws?.root || "";
      const normKey = rawPath
        ? rawPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
        : row.workspaceId
          ? `ws:${row.tool}:${row.workspaceId}`
          : "__unrooted__";
      const displayPath = rawPath || (row.workspaceId ? row.workspaceId : "");
      const displayName = rawPath
        ? projectBaseName(rawPath, t("sessionsUnrootedProject"))
        : ws?.name || t("sessionsUnrootedProject");
      const timeMs = Date.parse(row.updatedAt || row.createdAt || 0) || 0;
      const createdMsVal = Date.parse(row.createdAt || row.updatedAt || 0) || 0;

      if (!groups.has(normKey)) {
        groups.set(normKey, {
          key: normKey,
          name: displayName,
          path: displayPath,
          latestAt: row.updatedAt || row.createdAt || null,
          latestMs: timeMs,
          createdMs: createdMsVal,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          sessions: [],
        });
      }
      const g = groups.get(normKey);
      g.sessions.push(row);
      if (row.tokens && row.tokens.total > 0) {
        g.tokens.input += row.tokens.input || 0;
        g.tokens.output += row.tokens.output || 0;
        g.tokens.cacheRead += row.tokens.cacheRead || 0;
        g.tokens.cacheWrite += row.tokens.cacheWrite || 0;
        g.tokens.total += row.tokens.total || 0;
      }
      if (timeMs > g.latestMs) {
        g.latestMs = timeMs;
        g.latestAt = row.updatedAt || row.createdAt || null;
      }
      if (createdMsVal > g.createdMs) {
        g.createdMs = createdMsVal;
      }
    }
    const dir = sortDir === "asc" ? 1 : -1;
    const groupMetric = (g) => {
      if (sortBy === "tokens") return Number(g.tokens?.total || 0);
      if (sortBy === "createdAt") return Number(g.createdMs || 0);
      return Number(g.latestMs || 0);
    };
    return [...groups.values()].sort((a, b) => {
      const diff = groupMetric(a) - groupMetric(b);
      if (diff !== 0) return diff * dir;
      if (b.latestMs !== a.latestMs) return b.latestMs - a.latestMs;
      return String(a.name || "").localeCompare(String(b.name || ""));
    });
  }, [filteredSessions, workspaceLookup, t, sortBy, sortDir]);

  const loadDetail = useCallback(
    async (row, deviceOverride = device) => {
      setPreview(null);
      setPreviewBusy(true);
      setError(null);
      try {
        const out = await fetchSessionPreview(null, row.workspaceId, row.id, row.status, {
          tool: row.tool,
          sourcePath: row.sourcePath || null,
          device: deviceOverride,
        });
        setPreview(out);
      } catch (e) {
        setError(e?.message || String(e));
      } finally {
        setPreviewBusy(false);
      }
    },
    [device]
  );

  useEffect(() => {
    if (view === "detail" && detailRow) {
      loadDetail(detailRow, detailRow.device || device);
    }
  }, [view, detailRow, device, loadDetail]);

  const openDetail = (row) => {
    setDetailRow(row);
    setView("detail");
    setMsgFilter("all");
    setDetailQuery("");
    setActiveMatchIdx(0);
    setCopiedResume(false);
    writeDetailUrl(row, device);
    // No loadDetail() here: the effect above fires on the view/detailRow
    // change and owns the fetch. Calling it here too sent two preview
    // requests per open (and let the slower one overwrite the newer result).
  };

  const backToList = () => {
    setView("list");
    setDetailRow(null);
    setPreview(null);
    setDetailQuery("");
    setActiveMatchIdx(0);
    if (typeof window !== "undefined") {
      window.history.replaceState({}, "", "/sessions");
    }
    onBackToList?.();
  };

  // 详情页按 Esc 回列表；输入框聚焦或弹窗打开时不拦截。
  useEffect(() => {
    if (view !== "detail") return undefined;
    const onKey = (e) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const el = e.target;
      if (el instanceof HTMLElement && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) {
        return;
      }
      if (document.querySelector('[role="dialog"]')) return;
      backToList();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const toggleGroup = (key) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const canWriteRow = (row) => {
    if (device !== "local") return false;
    const src = sources.find((s) => s.id === row.tool);
    return Boolean(src?.writable);
  };

  const onArchiveToggle = async (e, row) => {
    e.stopPropagation();
    if (!canWriteRow(row)) return;
    try {
      setBusy(true);
      if (row.status === "archived") {
        await unarchiveSession(null, row.workspaceId, row.id, row.tool);
      } else {
        await archiveSession(null, row.workspaceId, row.id, row.tool);
      }
      await reload(true);
    } catch (err) {
      setError(err?.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const onDeleteRow = async (e, row) => {
    e.stopPropagation();
    if (!canWriteRow(row)) return;
    if (!window.confirm(t("confirmDeleteSession"))) return;
    try {
      setBusy(true);
      await deleteSession(null, row.workspaceId, row.id, row.status, row.tool);
      await reload(true);
    } catch (err) {
      setError(err?.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const copyResume = async (row) => {
    const cmd = resumeCommandFor(row);
    if (!cmd || !navigator?.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedResume(true);
      setTimeout(() => setCopiedResume(false), 1800);
    } catch {
      /* ignore */
    }
  };

  const visibleMessages = useMemo(() => {
    const list = preview?.messages || [];
    if (msgFilter === "user") return list.filter((m) => m.role === "user");
    return list;
  }, [preview, msgFilter]);

  const detailMatches = useMemo(() => {
    const q = detailQuery.trim().toLowerCase();
    if (!q) return [];
    const matches = [];
    const allMsgs = preview?.messages || [];
    visibleMessages.forEach((msg, i) => {
      if (String(msg.text || "").toLowerCase().includes(q)) {
        const origIdx = msgFilter === "all" ? i : allMsgs.indexOf(msg);
        matches.push(origIdx);
      }
    });
    return matches;
  }, [detailQuery, visibleMessages, preview, msgFilter]);

  useEffect(() => {
    setActiveMatchIdx(0);
    if (detailMatches.length > 0) {
      const el = msgRefs.current.get(detailMatches[0]);
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
  }, [detailQuery, detailMatches]);

  const jumpMatch = (delta) => {
    if (!detailMatches.length) return;
    const nextIdx = (activeMatchIdx + delta + detailMatches.length) % detailMatches.length;
    setActiveMatchIdx(nextIdx);
    const el = msgRefs.current.get(detailMatches[nextIdx]);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  };

  const tocTurns = useMemo(() => {
    const out = [];
    (preview?.messages || []).forEach((m, idx) => {
      if (m.role === "user") {
        out.push({ idx, time: m.time, text: m.text });
      }
    });
    return out;
  }, [preview]);

  const scrollToTurn = (idx) => {
    const el = msgRefs.current.get(idx);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const scrollToLatest = () => {
    if (streamRef.current) {
      streamRef.current.scrollTo({ top: streamRef.current.scrollHeight, behavior: "smooth" });
    }
  };

  if (view === "detail" && detailRow) {
    const title = preview?.title || detailRow.title || detailRow.id;
    const projectPath = preview?.projectPath || detailRow.projectPath || "";
    const createdAt = preview?.createdAt || detailRow.createdAt;
    const updatedAt = preview?.updatedAt || detailRow.updatedAt;
    const resumeCmd = resumeCommandFor(detailRow);

    return (
      <div className="flex flex-col gap-3 pb-8">
        {/* Detail Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="shrink-0 gap-1.5"
              onClick={backToList}
            >
              <ArrowLeft className="h-4 w-4" aria-hidden />
              {t("sessionsBack")}
            </Button>
            <ProviderMark tool={detailRow.tool} size={18} />
            <h1 className="min-w-0 truncate text-base font-semibold text-foreground" title={title}>
              {title}
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {resumeCmd ? (
              <Button
                type="button"
                size="sm"
                variant="default"
                className="gap-1.5"
                onClick={() => copyResume(detailRow)}
              >
                {copiedResume ? (
                  <Check className="h-3.5 w-3.5" aria-hidden />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden />
                )}
                {copiedResume ? t("sessionsResumeCopied") : t("sessionsCopyResume")}
              </Button>
            ) : null}
            <Button
              type="button"
              size="icon"
              variant={showToc ? "secondary" : "outline"}
              className="h-8 w-8"
              onClick={() => setShowToc((v) => !v)}
              aria-label={t("sessionsTocTitle")}
              title={t("sessionsTocTitle")}
            >
              <PanelRight className="h-4 w-4" aria-hidden />
            </Button>
          </div>
        </div>

        {/* Metadata + Message filter strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3.5 py-2">
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            {projectPath ? (
              <span className="inline-flex items-center gap-1.5 font-mono text-foreground/85" title={projectPath}>
                <FolderOpen className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />
                <span className="max-w-[24rem] truncate">{projectPath}</span>
              </span>
            ) : null}
            {createdAt || updatedAt ? (
              <span className="num">
                {formatWhen(createdAt, locale)} → {formatWhen(updatedAt, locale)}
              </span>
            ) : null}
            {tocTurns.length > 0 ? (
              <span className="num">{tocTurns.length} {t("messages")}</span>
            ) : null}
            {detailRow.tokens?.total > 0 ? (
              <Badge
                variant="secondary"
                className="num"
                title={tokenBreakdownTitle(detailRow.tokens, t, locale)}
              >
                {t("sessionsTokensLabel").replace("{tokens}", fmtTokensCompact(detailRow.tokens.total))}
              </Badge>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* In-conversation search */}
            <div className="flex items-center gap-1">
              <div className="relative w-48 sm:w-56">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <Input
                  value={detailQuery}
                  onChange={(e) => setDetailQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      jumpMatch(e.shiftKey ? -1 : 1);
                    }
                  }}
                  placeholder={t("sessionsDetailSearchPlaceholder")}
                  aria-label={t("sessionsDetailSearchPlaceholder")}
                  className="h-8 pl-8 pr-7 text-xs"
                />
                {detailQuery ? (
                  <button
                    type="button"
                    onClick={() => setDetailQuery("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    aria-label={t("sessionsDetailClearSearch")}
                  >
                    <X className="h-3.5 w-3.5" aria-hidden />
                  </button>
                ) : null}
              </div>
              {detailQuery.trim() ? (
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  <span className="num min-w-[3rem] text-center">
                    {detailMatches.length > 0
                      ? `${activeMatchIdx + 1} / ${detailMatches.length}`
                      : t("sessionsDetailNoMatch")}
                  </span>
                  <Button
                    type="button"
                    size="icon"
                    variant="outline"
                    className="h-8 w-7"
                    disabled={detailMatches.length === 0}
                    onClick={() => jumpMatch(-1)}
                    aria-label={t("sessionsDetailPrevMatch")}
                    title={t("sessionsDetailPrevMatch")}
                  >
                    <ChevronUp className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                  <Button
                    type="button"
                    size="icon"
                    variant="outline"
                    className="h-8 w-7"
                    disabled={detailMatches.length === 0}
                    onClick={() => jumpMatch(1)}
                    aria-label={t("sessionsDetailNextMatch")}
                    title={t("sessionsDetailNextMatch")}
                  >
                    <ChevronDown className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                </div>
              ) : null}
            </div>

            <div className="inline-flex rounded-md border border-border bg-secondary/50 p-0.5 text-xs">
              <button
                type="button"
                className={cn(
                  "rounded px-2.5 py-1 transition-colors",
                  renderMode === "markdown"
                    ? "bg-background font-medium text-foreground shadow-sm"
                    : "text-muted-foreground"
                )}
                onClick={() => setRenderMode("markdown")}
              >
                {t("sessionsRenderMarkdown")}
              </button>
              <button
                type="button"
                className={cn(
                  "rounded px-2.5 py-1 transition-colors",
                  renderMode === "raw"
                    ? "bg-background font-medium text-foreground shadow-sm"
                    : "text-muted-foreground"
                )}
                onClick={() => setRenderMode("raw")}
              >
                {t("sessionsRenderRaw")}
              </button>
            </div>

            <div className="inline-flex rounded-md border border-border bg-secondary/50 p-0.5 text-xs">
              <button
                type="button"
                className={cn(
                  "rounded px-2.5 py-1 transition-colors",
                  msgFilter === "all" ? "bg-background font-medium text-foreground shadow-sm" : "text-muted-foreground"
                )}
                onClick={() => setMsgFilter("all")}
              >
                {t("sessionsFilterMessagesAll")}
              </button>
              <button
                type="button"
                className={cn(
                  "rounded px-2.5 py-1 transition-colors",
                  msgFilter === "user" ? "bg-background font-medium text-foreground shadow-sm" : "text-muted-foreground"
                )}
                onClick={() => setMsgFilter("user")}
              >
                {t("sessionsFilterMessagesUser")}
              </button>
            </div>
          </div>
        </div>

        {/* Main stream + Right Conversation Outline */}
        <div className="flex gap-4 items-start">
          <Card className="relative min-w-0 flex-1">
            <CardContent className="p-4">
              {previewBusy ? (
                <p className="py-8 text-center text-sm text-muted-foreground">{t("sessionsLoading")}</p>
              ) : error ? (
                <ErrorBar message={error} />
              ) : !preview ? (
                <p className="py-8 text-center text-sm text-muted-foreground">{t("sessionsPreviewEmpty")}</p>
              ) : (
                <div
                  ref={streamRef}
                  className="flex max-h-[min(72vh,46rem)] flex-col gap-3 overflow-y-auto thin-scroll pr-1"
                >
                  {preview.truncated ? (
                    <p className="t-caption text-warning">
                      {t("sessionsPreviewTruncated")}
                    </p>
                  ) : null}
                  {visibleMessages.map((msg, i) => {
                    const isUser = msg.role === "user";
                    const origIdx = msgFilter === "all" ? i : (preview.messages || []).indexOf(msg);
                    const isActiveMatch = detailMatches.length > 0 && detailMatches[activeMatchIdx] === origIdx;
                    const isAnyMatch = detailMatches.includes(origIdx);
                    return (
                      <div
                        key={`${msg.role}-${origIdx}`}
                        ref={(el) => {
                          if (el) msgRefs.current.set(origIdx, el);
                          else msgRefs.current.delete(origIdx);
                        }}
                        className={cn(
                          "rounded-lg border px-3.5 py-2.5 transition-shadow",
                          isUser
                            ? "ml-auto w-full max-w-[88%] border-primary/25 bg-primary/10"
                            : "mr-auto w-full max-w-[94%] border-border/70 bg-secondary/25",
                          isActiveMatch
                            ? "ring-2 ring-primary border-primary/60"
                            : isAnyMatch
                              ? "border-warning/50"
                              : ""
                        )}
                      >
                        <div className="mb-1 flex items-baseline justify-between gap-2 t-caption ">
                          <span className="font-medium uppercase tracking-wide">{msg.role}</span>
                          <span className="num">{formatWhen(msg.time, locale)}</span>
                        </div>
                        {renderMode === "markdown" ? (
                          <MarkdownBody
                            text={msg.text}
                            copyLabel={t("sessionsCopyCode")}
                            copiedLabel={t("sessionsCopiedCode")}
                            highlightQuery={isAnyMatch ? detailQuery : ""}
                          />
                        ) : (
                          <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-foreground">
                            {highlightText(msg.text, isAnyMatch ? detailQuery : "", `raw-${origIdx}`)}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                  {visibleMessages.length === 0 ? (
                    <p className="py-6 text-center text-sm text-muted-foreground">{t("sessionsPreviewNoMessages")}</p>
                  ) : null}
                </div>
              )}

              {visibleMessages.length > 3 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="absolute bottom-4 right-5 gap-1 shadow-md"
                  onClick={scrollToLatest}
                >
                  <ArrowDown className="h-3.5 w-3.5" aria-hidden />
                  {t("sessionsScrollLatest")}
                </Button>
              ) : null}
            </CardContent>
          </Card>

          {showToc ? (
            <Card className="hidden w-72 shrink-0 lg:block">
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center justify-between text-xs font-medium text-muted-foreground">
                  <span>{t("sessionsTocTitle")}</span>
                  <span className="num">{tocTurns.length}</span>
                </CardTitle>
              </CardHeader>
              <CardContent className="p-2 pt-0">
                <div className="max-h-[min(66vh,42rem)] overflow-y-auto thin-scroll flex flex-col gap-1.5">
                  {tocTurns.length === 0 ? (
                    <p className="px-2 py-4 text-xs text-muted-foreground">{t("sessionsTocEmpty")}</p>
                  ) : (
                    tocTurns.map((turn) => (
                      <button
                        key={turn.idx}
                        type="button"
                        onClick={() => {
                          if (msgFilter !== "all") setMsgFilter("all");
                          setTimeout(() => scrollToTurn(turn.idx), 20);
                        }}
                        className="flex flex-col gap-1 rounded-md border border-transparent px-2.5 py-2 text-left transition-colors hover:border-border hover:bg-secondary/50"
                      >
                        <div className="flex items-center justify-between gap-2 t-caption ">
                          <span className="font-medium">#{turn.idx + 1}</span>
                          <span className="num">{formatWhen(turn.time, locale)}</span>
                        </div>
                        <p className="line-clamp-2 text-xs text-foreground/90">{turn.text}</p>
                      </button>
                    ))
                  )}
                </div>
              </CardContent>
            </Card>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 pb-8">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <CardTitle>{t("sessionsTitle")}</CardTitle>
              <CardDescription className="mt-1">{t("sessionsSubtitle")}</CardDescription>
            </div>
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" className="gap-1.5" disabled={busy} onClick={() => reload(true)}>
                <RefreshCw className={cn("h-3.5 w-3.5", busy && "icon-spin")} aria-hidden />
                {busy ? t("sessionsLoading") : t("sessionsRefresh")}
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent className="flex flex-col gap-3">
          {/* Filter Bar: 1. Device -> 2. Tool (with count) -> 3. Status -> 4. Search -> 5. By Time / By Project */}
          <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center flex-1">
              {/* 1. DEVICE FIRST */}
              <Select
                value={device}
                onValueChange={(next) => {
                  setDevice(next);
                  setTool("all");
                  setExpandedGroups(new Set());
                }}
              >
                <SelectTrigger className="w-full sm:w-44" aria-label={t("sessionsFilterDevice")}>
                  <SelectValue placeholder={t("sessionsFilterDevice")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="local">{t("sessionsDeviceLocal")}</SelectItem>
                  {peers.map((p) => (
                    <SelectItem key={p.device} value={p.device}>
                      {p.device}
                      {!p.hasLive && !p.baseUrl ? ` (${t("sessionsPeerManifestOnly")})` : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              {/* 2. TOOL WITH COUNTS */}
              <Select value={tool} onValueChange={setTool}>
                <SelectTrigger
                  className="w-full sm:w-52 [&>span]:!flex [&>span]:flex-1 [&>span]:min-w-0 [&>span]:items-center"
                  aria-label={t("sessionsFilterTool")}
                >
                  <SelectValue placeholder={t("sessionsFilterTool")} />
                </SelectTrigger>
                <SelectContent className="min-w-[14rem]">
                  <SelectItem value="all">
                    <span className="flex w-full items-center justify-between gap-3">
                      <span className="truncate">{t("sessionsToolAll")}</span>
                      <span className="num ml-auto shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                        {visibleSessions.length}
                      </span>
                    </span>
                  </SelectItem>
                  {visibleSources.map((s) => (
                    <SelectItem key={s.id} value={s.id} disabled={!s.available && !(countsByTool[s.id] > 0)}>
                      <span className="flex w-full items-center justify-between gap-3">
                        <span className="inline-flex min-w-0 items-center gap-1.5">
                          <ProviderMark tool={s.id} size={14} />
                          <span className="truncate">{s.label}</span>
                          {!s.available && !(countsByTool[s.id] > 0) ? (
                            <span className="t-caption ">({t("sessionsUnavailable")})</span>
                          ) : null}
                        </span>
                        <span className="num ml-auto shrink-0 text-right text-xs text-muted-foreground tabular-nums">
                          {countsByTool[s.id] ?? 0}
                        </span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              {/* 3. STATUS */}
              <Select value={status} onValueChange={setStatus}>
                <SelectTrigger className="w-full sm:w-28" aria-label={t("sessionsFilterStatus")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="active">{t("sessionsStatusActive")}</SelectItem>
                  <SelectItem value="archived">{t("sessionsStatusArchived")}</SelectItem>
                  <SelectItem value="all">{t("sessionsStatusAll")}</SelectItem>
                </SelectContent>
              </Select>

              {/* 4. SORT FIELD + DIRECTION */}
              <div className="flex w-full items-center gap-1.5 sm:w-auto">
                <Select value={sortBy} onValueChange={setSortBy}>
                  <SelectTrigger className="w-full sm:w-32" aria-label={t("sessionsSortUpdated")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="updatedAt">{t("sessionsSortUpdated")}</SelectItem>
                    <SelectItem value="createdAt">{t("sessionsSortCreated")}</SelectItem>
                    <SelectItem value="tokens">{t("sessionsSortTokens")}</SelectItem>
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="h-9 w-9 shrink-0"
                  onClick={() => setSortDir((d) => (d === "desc" ? "asc" : "desc"))}
                  title={sortDir === "desc" ? t("sessionsSortDesc") : t("sessionsSortAsc")}
                  aria-label={sortDir === "desc" ? t("sessionsSortDesc") : t("sessionsSortAsc")}
                >
                  {sortDir === "desc" ? (
                    <ArrowDownWideNarrow className="h-4 w-4" aria-hidden />
                  ) : (
                    <ArrowUpNarrowWide className="h-4 w-4" aria-hidden />
                  )}
                </Button>
              </div>

              {/* 5. SEARCH */}
              <div className="relative w-full sm:flex-1 sm:min-w-[14rem] sm:max-w-md">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("sessionsSearchPlaceholder")}
                  className="pl-8"
                  aria-label={t("sessionsSearchPlaceholder")}
                />
              </div>
            </div>

            {/* 5. BY TIME / BY PROJECT SWITCH */}
            <div className="inline-flex shrink-0 items-center self-start rounded-lg border border-border bg-secondary/60 p-0.5 text-xs">
              <button
                type="button"
                className={cn(
                  "rounded-md px-3 py-1.5 transition-colors",
                  viewMode === "time"
                    ? "bg-background font-medium text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                )}
                onClick={() => setViewMode("time")}
              >
                {t("sessionsViewByTime")}
              </button>
              <button
                type="button"
                className={cn(
                  "rounded-md px-3 py-1.5 transition-colors",
                  viewMode === "project"
                    ? "bg-background font-medium text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                )}
                onClick={() => setViewMode("project")}
              >
                {t("sessionsViewByProject")}
              </button>
            </div>
          </div>

          {peers.length === 0 ? (
            <p className="t-caption">{t("sessionsPeersEmptyHint")}</p>
          ) : null}

          {peerNeedsLive ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-secondary/40 px-3.5 py-2.5 text-xs">
              <span className="text-muted-foreground">{t("sessionsPeerNeedLive")}</span>
              {onOpenSettings ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onOpenSettings("privacy")}
                >
                  {t("sessionsOpenPrivacySettings")}
                </Button>
              ) : null}
            </div>
          ) : (
            <div
              className="max-h-[min(72vh,44rem)] overflow-auto thin-scroll rounded-lg border border-border bg-card"
              role="region"
              aria-label={t("sessionsListLabel")}
              tabIndex={0}
            >
              {filteredSessions.length === 0 ? (
                <div className="p-4">
                  <EmptyState
                    message={t("sessionsEmpty")}
                    hint={filtersNarrowed ? t("emptyFilteredHint") : null}
                    action={
                      filtersNarrowed ? (
                        <Button variant="outline" size="sm" onClick={clearAllFilters}>
                          {t("clearFilters")}
                        </Button>
                      ) : null
                    }
                  />
                </div>
              ) : viewMode === "project" ? (
                <ul className="divide-y divide-border/70">
                  {projectGroups.map((group) => {
                    const isOpen = query.trim().length > 0 || expandedGroups.has(group.key);
                    return (
                      <li key={group.key}>
                        <button
                          type="button"
                          onClick={() => toggleGroup(group.key)}
                          className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-secondary/40"
                          aria-expanded={isOpen}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            {isOpen ? (
                              <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                            ) : (
                              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                            )}
                            <Folder className="h-4 w-4 shrink-0 text-muted-foreground/80" aria-hidden />
                            <span className="truncate text-sm font-medium text-foreground">{group.name}</span>
                            {group.path ? (
                              <span className="hidden truncate font-mono text-xs text-muted-foreground sm:inline" title={group.path}>
                                {group.path}
                              </span>
                            ) : null}
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            {group.tokens?.total > 0 ? (
                              <Badge
                                variant="secondary"
                                className="num font-normal"
                                title={tokenBreakdownTitle(group.tokens, t, locale)}
                              >
                                {t("sessionsTokensLabel").replace("{tokens}", fmtTokensCompact(group.tokens.total))}
                              </Badge>
                            ) : null}
                            <span className="num text-xs text-muted-foreground">
                              {t("sessionsGroupCount").replace("{n}", String(group.sessions.length))} ·{" "}
                              {formatRelative(group.latestAt, locale)}
                            </span>
                          </div>
                        </button>

                        {isOpen ? (
                          <ul className="border-t border-border/50 bg-secondary/15 divide-y divide-border/50">
                            {group.sessions.map((row) => {
                              const writable = canWriteRow(row);
                              return (
                                <li
                                  key={`${row.tool}:${row.workspaceId || ""}:${row.id}`}
                                  className="flex items-center justify-between gap-2 pl-10 pr-3 py-2.5 transition-colors hover:bg-secondary/45"
                                >
                                  <button
                                    type="button"
                                    className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                                    onClick={() => openDetail(row)}
                                  >
                                    <div className="flex items-center justify-between gap-2 min-w-0">
                                      <div className="flex items-center gap-2 min-w-0">
                                        <ProviderMark tool={row.tool} size={14} />
                                        <span className="truncate text-sm font-medium text-foreground">
                                          {row.title || row.id}
                                        </span>
                                        {row.status && row.status !== "active" ? (
                                          <Badge variant="secondary">{row.status}</Badge>
                                        ) : null}
                                      </div>
                                      {row.tokens?.total > 0 ? (
                                        <span
                                          className="num shrink-0 rounded bg-secondary/80 px-1.5 py-0.5 t-caption "
                                          title={tokenBreakdownTitle(row.tokens, t, locale)}
                                        >
                                          {t("sessionsTokensLabel").replace("{tokens}", fmtTokensCompact(row.tokens.total))}
                                        </span>
                                      ) : null}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-x-2 pl-5 t-caption ">
                                      <span>{row.tool}</span>
                                      <span className="num">{formatWhen(row.updatedAt, locale)}</span>
                                    </div>
                                  </button>

                                  {writable ? (
                                    <div className="flex shrink-0 items-center gap-1">
                                      <Button
                                        type="button"
                                        size="icon"
                                        variant="ghost"
                                        className="h-7 w-7 text-muted-foreground"
                                        disabled={busy}
                                        onClick={(e) => onArchiveToggle(e, row)}
                                        aria-label={row.status === "archived" ? t("unarchive") : t("archive")}
                                        title={row.status === "archived" ? t("unarchive") : t("archive")}
                                      >
                                        {row.status === "archived" ? (
                                          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                                        ) : (
                                          <Archive className="h-3.5 w-3.5" aria-hidden />
                                        )}
                                      </Button>
                                      <Button
                                        type="button"
                                        size="icon"
                                        variant="ghost"
                                        className="h-7 w-7 text-destructive hover:text-destructive"
                                        disabled={busy}
                                        onClick={(e) => onDeleteRow(e, row)}
                                        aria-label={t("delete")}
                                        title={t("delete")}
                                      >
                                        <Trash2 className="h-3.5 w-3.5" aria-hidden />
                                      </Button>
                                    </div>
                                  ) : null}
                                </li>
                              );
                            })}
                          </ul>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <ul className="divide-y divide-border/70">
                  {filteredSessions.map((row) => {
                    const writable = canWriteRow(row);
                    return (
                      <li
                        key={`${row.tool}:${row.workspaceId || ""}:${row.id}`}
                        className="flex items-center justify-between gap-2 px-4 py-3 transition-colors hover:bg-secondary/40"
                      >
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 flex-col gap-0.5 text-left"
                          onClick={() => openDetail(row)}
                        >
                          <div className="flex items-baseline justify-between gap-3">
                            <span className="inline-flex min-w-0 items-center gap-2">
                              <ProviderMark tool={row.tool} size={14} />
                              <span className="truncate text-sm font-medium text-foreground">
                                {row.title || row.id}
                              </span>
                              {row.status && row.status !== "active" ? (
                                <Badge variant="secondary">{row.status}</Badge>
                              ) : null}
                            </span>
                            <div className="flex shrink-0 items-center gap-2">
                              {row.tokens?.total > 0 ? (
                                <span
                                  className="num rounded bg-secondary/80 px-1.5 py-0.5 t-caption "
                                  title={tokenBreakdownTitle(row.tokens, t, locale)}
                                >
                                  {t("sessionsTokensLabel").replace("{tokens}", fmtTokensCompact(row.tokens.total))}
                                </span>
                              ) : null}
                              <span className="num t-caption ">
                                {formatWhen(row.updatedAt, locale)}
                              </span>
                            </div>
                          </div>
                          <div className="flex flex-wrap gap-x-2 pl-5 t-caption ">
                            <span>{row.tool}</span>
                            {row.projectPath ? (
                              <span className="truncate font-mono" title={row.projectPath}>
                                {row.projectPath}
                              </span>
                            ) : null}
                          </div>
                        </button>

                        {writable ? (
                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              type="button"
                              size="icon"
                              variant="ghost"
                              className="h-7 w-7 text-muted-foreground"
                              disabled={busy}
                              onClick={(e) => onArchiveToggle(e, row)}
                              aria-label={row.status === "archived" ? t("unarchive") : t("archive")}
                              title={row.status === "archived" ? t("unarchive") : t("archive")}
                            >
                              {row.status === "archived" ? (
                                <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                              ) : (
                                <Archive className="h-3.5 w-3.5" aria-hidden />
                              )}
                            </Button>
                            <Button
                              type="button"
                              size="icon"
                              variant="ghost"
                              className="h-7 w-7 text-destructive hover:text-destructive"
                              disabled={busy}
                              onClick={(e) => onDeleteRow(e, row)}
                              aria-label={t("delete")}
                              title={t("delete")}
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden />
                            </Button>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {error ? <ErrorBar size="sm" message={error} /> : null}
        </CardContent>
      </Card>
    </div>
  );
}
