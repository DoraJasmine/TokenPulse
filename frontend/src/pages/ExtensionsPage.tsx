import { useEffect, useMemo, useState } from "react";
import type {
  ExtensionsInventory,
  McpHealthResult,
  McpServerEntry,
  SkillDetail,
  SkillEntry,
} from "../types";
import {
  deleteMcpServer,
  deleteSkill,
  distributeSkill,
  fetchExtensions,
  fetchJson,
  fetchSkillContent,
  importSkillFromDir,
  probeMcpHealth,
  saveSkill,
  toggleMcpServer,
  upsertMcpServer,
} from "../lib/api";

interface PeerManifestMcp {
  tool: string;
  toolLabel: string;
  name: string;
  transport: string;
  target: string;
  args: string[];
  envKeys: string[];
  headerKeys: string[];
  disabled: boolean;
}

interface PeerManifestFile {
  device: string;
  exportedAt: string;
  mcpServers: PeerManifestMcp[];
  skills: { tool: string; toolLabel: string; dirName: string; name: string; description?: string | null }[];
}

interface SavedPeerManifests {
  lastSync: string | null;
  error: string | null;
  manifests: PeerManifestFile[];
}
import { SegmentedTabs } from "../components/SegmentedControl";
import { ProviderMark } from "../components/ProviderMark";
import { IconClose, IconPlus, IconRefresh, IconSearch } from "../components/Icons";

type ExtTab = "mcp" | "skills";

const EXT_TABS: { value: ExtTab; label: string }[] = [
  { value: "mcp", label: "MCP 服务器" },
  { value: "skills", label: "Skills 技能" },
];

const SKILL_TOOL_OPTIONS: { id: string; label: string }[] = [
  { id: "shared", label: "Shared (.agents)" },
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "kimi-code", label: "Kimi Code" },
  { id: "dsh", label: "dsh" },
  { id: "omp", label: "Oh My Pi" },
  { id: "zcode", label: "ZCode" },
  { id: "antigravity", label: "Antigravity" },
  { id: "cursor", label: "Cursor" },
];

interface ExtensionsPageProps {
  readOnly?: boolean;
  initialSection?: ExtTab;
  onSectionChange?: (section: ExtTab) => void;
}

interface McpEditorState {
  isNew: boolean;
  tool: string;
  name: string;
  scope: "global" | "project";
  projectPath: string;
  transport: "stdio" | "http" | "sse";
  target: string;
  argsText: string;
  preservedEnvKeys: string[];
  preservedHeaderKeys: string[];
  kvLines: string;
  disabled: boolean;
}

function mcpKey(srv: McpServerEntry): string {
  return `${srv.tool}:${srv.scope ?? "global"}:${srv.projectPath ?? ""}:${srv.name}`;
}

function parseKvLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

export function ExtensionsPage({
  readOnly = false,
  initialSection = "mcp",
  onSectionChange,
}: ExtensionsPageProps) {
  const [tab, setTabState] = useState<ExtTab>(initialSection);
  const [viewMode, setViewMode] = useState<"list" | "matrix">("list");
  const [search, setSearch] = useState("");
  const [toolFilter, setToolFilter] = useState<string>("all");
  const [activePeer, setActivePeer] = useState<string>("");
  const [remotePeers, setRemotePeers] = useState<string[]>([]);
  const [data, setData] = useState<ExtensionsInventory | null>(null);
  const [peerManifests, setPeerManifests] = useState<SavedPeerManifests | null>(null);
  const [importSkillModal, setImportSkillModal] = useState<{
    sourcePath: string;
    targetTool: string;
    dirName: string;
    overwrite: boolean;
  } | null>(null);
  const [peerDiffDraft, setPeerDiffDraft] = useState<{
    peerDevice: string;
    incoming: PeerManifestMcp;
    existing: McpServerEntry | null;
  } | null>(null);
  const effectiveReadOnly = readOnly || Boolean(activePeer);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [healthMap, setHealthMap] = useState<Record<string, McpHealthResult>>({});
  const [probingKey, setProbingKey] = useState<string | null>(null);

  const [mcpEditor, setMcpEditor] = useState<McpEditorState | null>(null);
  const [mcpSaving, setMcpSaving] = useState(false);
  const [confirmDeleteMcp, setConfirmDeleteMcp] = useState<McpServerEntry | null>(null);

  const [skillEditor, setSkillEditor] = useState<{
    isNew: boolean;
    tool: string;
    dirName: string;
    readOnly: boolean;
    content: string;
  } | null>(null);
  const [skillSaving, setSkillSaving] = useState(false);
  const [distributeTarget, setDistributeTarget] = useState<{
    skill: SkillEntry;
    selectedTools: string[];
    overwrite: boolean;
  } | null>(null);
  const [confirmDeleteSkill, setConfirmDeleteSkill] = useState<SkillEntry | null>(null);

  useEffect(() => {
    setTabState(initialSection);
  }, [initialSection]);

  const setTab = (next: ExtTab) => {
    setTabState(next);
    onSectionChange?.(next);
  };

  const load = (peerOverride?: string) => {
    const targetPeer = peerOverride !== undefined ? peerOverride : activePeer;
    setLoading(true);
    setError(null);
    const req = targetPeer
      ? fetchJson<ExtensionsInventory>(
          `/api/remote-node/peer/${encodeURIComponent(targetPeer)}/extensions`,
        )
      : fetchExtensions();
    req
      .then((res) => {
        setData(res);
        setLoading(false);
      })
      .catch((err: unknown) => {
        setError(
          err instanceof Error
            ? err.message
            : targetPeer
              ? `读取远端设备「${targetPeer}」扩展失败`
              : "扫描本地扩展失败",
        );
        setLoading(false);
      });
    fetchJson<SavedPeerManifests>("/api/sync/manifests")
      .then(setPeerManifests)
      .catch(() => {
        /* ignore */
      });
    fetchJson<{ peers?: { device: string }[] }>("/api/remote-node")
      .then((res) => {
        setRemotePeers((res.peers ?? []).map((p) => p.device).filter(Boolean));
      })
      .catch(() => {
        /* ignore */
      });
  };

  useEffect(() => {
    load(activePeer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePeer]);

  useEffect(() => {
    const onSse = (event: Event) => {
      const detail = (event as CustomEvent<{ type?: string }>).detail;
      if (detail?.type === "extensions-updated" && !activePeer) {
        load("");
      }
    };
    window.addEventListener("dm:sse", onSse);
    return () => window.removeEventListener("dm:sse", onSse);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePeer]);

  const q = search.trim().toLowerCase();
  const filteredMcp = useMemo(() => {
    const list = data?.mcpServers ?? [];
    return list.filter((item) => {
      if (toolFilter !== "all" && item.tool !== toolFilter) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.toolLabel.toLowerCase().includes(q) ||
        item.target.toLowerCase().includes(q) ||
        (item.projectPath ?? "").toLowerCase().includes(q)
      );
    });
  }, [data, q, toolFilter]);

  const filteredSkills = useMemo(() => {
    const list = data?.skills ?? [];
    return list.filter((item) => {
      if (toolFilter !== "all" && item.tool !== toolFilter) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        (item.dirName ?? "").toLowerCase().includes(q) ||
        (item.description ?? "").toLowerCase().includes(q) ||
        item.toolLabel.toLowerCase().includes(q)
      );
    });
  }, [data, q, toolFilter]);

  const toolCaps = data?.tools ?? [];
  const authorizedProjects = data?.authorizedProjects ?? [];

  const writableMcpTools = useMemo(
    () => toolCaps.filter((c) => c.mcpWritable),
    [toolCaps],
  );

  const mcpMatrixRows = useMemo(() => {
    const byName = new Map<
      string,
      { name: string; sample: McpServerEntry; byTool: Record<string, McpServerEntry> }
    >();
    for (const srv of filteredMcp) {
      let row = byName.get(srv.name);
      if (!row) {
        row = { name: srv.name, sample: srv, byTool: {} };
        byName.set(srv.name, row);
      }
      if (!row.byTool[srv.tool] || srv.scope === "global") {
        row.byTool[srv.tool] = srv;
      }
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [filteredMcp]);

  const skillMatrixRows = useMemo(() => {
    const byDir = new Map<
      string,
      { dirName: string; name: string; sample: SkillEntry; byTool: Record<string, SkillEntry> }
    >();
    for (const sk of filteredSkills) {
      const key = sk.dirName ?? sk.name;
      let row = byDir.get(key);
      if (!row) {
        row = { dirName: key, name: sk.name, sample: sk, byTool: {} };
        byDir.set(key, row);
      }
      row.byTool[sk.tool] = sk;
    }
    return [...byDir.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [filteredSkills]);

  const handleMatrixMcpDeploy = async (sample: McpServerEntry, targetTool: string) => {
    if (effectiveReadOnly) return;
    setNotice(null);
    try {
      await upsertMcpServer({
        tool: targetTool,
        name: sample.name,
        scope: "global",
        transport:
          sample.transport === "http" || sample.transport === "sse" ? sample.transport : "stdio",
        target: sample.target,
        args: sample.args,
        disabled: false,
      });
      setNotice({
        kind: "ok",
        text: `已将 MCP「${sample.name}」部署到 ${targetTool}${
          sample.envKeys.length > 0 || (sample.headerKeys?.length ?? 0) > 0
            ? "（若依赖密钥请点击编辑补填环境变量/请求头）"
            : ""
        }`,
      });
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `跨工具部署失败：${err instanceof Error ? err.message : "目标工具不支持该传输类型"}`,
      });
    }
  };

  const handleMatrixSkillDeploy = async (sample: SkillEntry, targetTool: string) => {
    if (effectiveReadOnly) return;
    setNotice(null);
    try {
      await distributeSkill({
        sourceTool: sample.tool,
        dirName: sample.dirName ?? sample.name,
        targetTools: [targetTool],
        overwrite: true,
      });
      setNotice({
        kind: "ok",
        text: `已将 Skill「${sample.name}」同步到 ${targetTool}`,
      });
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `同步失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    }
  };

  const handleImportSkillDir = async () => {
    if (!importSkillModal || !importSkillModal.sourcePath.trim()) return;
    setNotice(null);
    try {
      const res = await importSkillFromDir({
        sourcePath: importSkillModal.sourcePath.trim(),
        targetTool: importSkillModal.targetTool,
        dirName: importSkillModal.dirName.trim() || undefined,
        overwrite: importSkillModal.overwrite,
      });
      setNotice({ kind: "ok", text: `已导入 Skill「${res.name}」到 ${res.tool}` });
      setImportSkillModal(null);
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `导入失败：${err instanceof Error ? err.message : "请确认目录存在且包含 SKILL.md"}`,
      });
    }
  };

  const openNewMcp = () => {
    const defaultTool = toolCaps.find((t) => t.installed)?.id ?? "claude-code";
    setMcpEditor({
      isNew: true,
      tool: defaultTool,
      name: "",
      scope: "global",
      projectPath: authorizedProjects[0] ?? "",
      transport: "stdio",
      target: "",
      argsText: "",
      preservedEnvKeys: [],
      preservedHeaderKeys: [],
      kvLines: "",
      disabled: false,
    });
  };

  const openEditMcp = (srv: McpServerEntry) => {
    setMcpEditor({
      isNew: false,
      tool: srv.tool,
      name: srv.name,
      scope: srv.scope === "project" ? "project" : "global",
      projectPath: srv.projectPath ?? "",
      transport:
        srv.transport === "http" || srv.transport === "sse" ? srv.transport : "stdio",
      target: srv.target,
      argsText: srv.args.join(" "),
      preservedEnvKeys: [...srv.envKeys],
      preservedHeaderKeys: [...(srv.headerKeys ?? [])],
      kvLines: "",
      disabled: srv.disabled,
    });
  };

  const handleSaveMcp = async () => {
    if (!mcpEditor || mcpSaving) return;
    setMcpSaving(true);
    setNotice(null);
    try {
      const args = mcpEditor.argsText
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const kv = parseKvLines(mcpEditor.kvLines);
      await upsertMcpServer({
        tool: mcpEditor.tool,
        name: mcpEditor.name.trim(),
        scope: mcpEditor.scope,
        projectPath: mcpEditor.scope === "project" ? mcpEditor.projectPath : undefined,
        transport: mcpEditor.transport,
        target: mcpEditor.target.trim(),
        args: mcpEditor.transport === "stdio" ? args : [],
        env: mcpEditor.transport === "stdio" ? kv : {},
        preserveEnvKeys: mcpEditor.transport === "stdio" ? mcpEditor.preservedEnvKeys : [],
        headers: mcpEditor.transport !== "stdio" ? kv : {},
        preserveHeaderKeys: mcpEditor.transport !== "stdio" ? mcpEditor.preservedHeaderKeys : [],
        disabled: mcpEditor.disabled,
      });
      setNotice({ kind: "ok", text: `已保存 MCP 服务器「${mcpEditor.name.trim()}」（已自动备份原配置）` });
      setMcpEditor(null);
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `保存失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setMcpSaving(false);
    }
  };

  const handleToggleMcp = async (srv: McpServerEntry) => {
    setNotice(null);
    try {
      await toggleMcpServer({
        tool: srv.tool,
        name: srv.name,
        scope: srv.scope,
        projectPath: srv.projectPath,
        disabled: !srv.disabled,
      });
      setNotice({
        kind: "ok",
        text: `${!srv.disabled ? "已禁用" : "已启用"} ${srv.toolLabel} · ${srv.name}`,
      });
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `切换失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    }
  };

  const handleDeleteMcp = async () => {
    if (!confirmDeleteMcp) return;
    setNotice(null);
    try {
      await deleteMcpServer({
        tool: confirmDeleteMcp.tool,
        name: confirmDeleteMcp.name,
        scope: confirmDeleteMcp.scope,
        projectPath: confirmDeleteMcp.projectPath,
        confirm: true,
      });
      setNotice({ kind: "ok", text: `已删除 MCP「${confirmDeleteMcp.name}」（已留存配置备份）` });
      setConfirmDeleteMcp(null);
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `删除失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    }
  };

  const handleProbeMcp = async (srv: McpServerEntry) => {
    const key = mcpKey(srv);
    setProbingKey(key);
    try {
      const res = await probeMcpHealth({
        tool: srv.tool,
        name: srv.name,
        scope: srv.scope,
        projectPath: srv.projectPath,
      });
      setHealthMap((prev) => ({ ...prev, [key]: res }));
    } catch (err: unknown) {
      setHealthMap((prev) => ({
        ...prev,
        [key]: {
          ok: false,
          verified: false,
          transport: srv.transport,
          latencyMs: 0,
          serverName: null,
          serverVersion: null,
          toolCount: null,
          httpStatus: null,
          detail: err instanceof Error ? err.message : "probe_error",
        },
      }));
    } finally {
      setProbingKey(null);
    }
  };

  const openSkillEditor = async (sk: SkillEntry) => {
    const dirName = sk.dirName ?? sk.name;
    setNotice(null);
    if (activePeer) {
      setSkillEditor({
        isNew: false,
        tool: sk.tool,
        dirName,
        readOnly: true,
        content: `# ${sk.name}\n\n${sk.description || "（远端只读视图仅展示摘要元数据，不远程拉取磁盘正文）"}`,
      });
      return;
    }
    try {
      const detail: SkillDetail = await fetchSkillContent(sk.tool, dirName);
      setSkillEditor({
        isNew: false,
        tool: detail.tool,
        dirName: detail.dirName,
        readOnly: detail.readOnly || effectiveReadOnly,
        content: detail.content,
      });
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `读取 SKILL.md 失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    }
  };

  const handleSaveSkill = async () => {
    if (!skillEditor || skillSaving || skillEditor.readOnly) return;
    setSkillSaving(true);
    setNotice(null);
    try {
      await saveSkill({
        tool: skillEditor.tool,
        dirName: skillEditor.dirName.trim(),
        content: skillEditor.content,
      });
      setNotice({ kind: "ok", text: `已保存 Skill「${skillEditor.dirName.trim()}」` });
      setSkillEditor(null);
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `保存 Skill 失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setSkillSaving(false);
    }
  };

  const handleDistributeSkill = async () => {
    if (!distributeTarget || distributeTarget.selectedTools.length === 0) return;
    setNotice(null);
    try {
      const res = await distributeSkill({
        sourceTool: distributeTarget.skill.tool,
        dirName: distributeTarget.skill.dirName ?? distributeTarget.skill.name,
        targetTools: distributeTarget.selectedTools,
        overwrite: distributeTarget.overwrite,
      });
      setNotice({
        kind: "ok",
        text: `已分发到 ${res.copiedTo.length} 个工具：${res.copiedTo.join(", ")}`,
      });
      setDistributeTarget(null);
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `分发失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    }
  };

  const handleDeleteSkill = async () => {
    if (!confirmDeleteSkill) return;
    setNotice(null);
    try {
      await deleteSkill({
        tool: confirmDeleteSkill.tool,
        dirName: confirmDeleteSkill.dirName ?? confirmDeleteSkill.name,
        confirm: true,
      });
      setNotice({ kind: "ok", text: `已删除 Skill「${confirmDeleteSkill.name}」` });
      setConfirmDeleteSkill(null);
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `删除失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    }
  };

  const editorToolCap = mcpEditor ? toolCaps.find((c) => c.id === mcpEditor.tool) : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs value={tab} onChange={setTab} options={EXT_TABS} />
          <SegmentedTabs
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: "list", label: "列表视图" },
              { value: "matrix", label: "9 工具矩阵" },
            ]}
          />
          <div className="relative">
            <IconSearch
              size={13}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={tab === "mcp" ? "搜索 MCP 名称、工具或命令..." : "搜索 Skill 名称或描述..."}
              className="h-8 w-60 rounded-md border border-border/80 bg-card pl-8 pr-3 text-xs text-foreground outline-none focus:border-primary"
            />
          </div>
          {remotePeers.length > 0 ? (
            <select
              aria-label="切换扩展设备"
              value={activePeer}
              onChange={(e) => setActivePeer(e.target.value)}
              className="h-8 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground outline-none focus:border-primary"
            >
              <option value="">本机扩展</option>
              {remotePeers.map((dev) => (
                <option key={dev} value={dev}>
                  远端只读 · {dev}
                </option>
              ))}
            </select>
          ) : null}
          <select
            aria-label="按工具筛选"
            value={toolFilter}
            onChange={(e) => setToolFilter(e.target.value)}
            className="h-8 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground outline-none focus:border-primary"
          >
            <option value="all">全部工具</option>
            {tab === "skills" ? <option value="shared">Shared (.agents)</option> : null}
            {toolCaps.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center gap-2">
          <span className="t-caption num">
            {data?.mcpServers.length ?? 0} 个 MCP · {data?.skills.length ?? 0} 个 Skills
          </span>
          {!effectiveReadOnly && tab === "mcp" ? (
            <button
              type="button"
              onClick={openNewMcp}
              className="inline-flex h-8 items-center gap-1 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
            >
              <IconPlus size={13} />
              <span>新增 MCP</span>
            </button>
          ) : null}
          {!effectiveReadOnly && tab === "skills" ? (
            <>
              <button
                type="button"
                onClick={() =>
                  setImportSkillModal({
                    sourcePath: "",
                    targetTool: "shared",
                    dirName: "",
                    overwrite: false,
                  })
                }
                className="inline-flex h-8 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground transition-colors hover:bg-secondary"
              >
                <span>从目录导入</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  setSkillEditor({
                    isNew: true,
                    tool: "shared",
                    dirName: "",
                    readOnly: false,
                    content: "---\nname: my-skill\ndescription: Brief description\n---\n\n# Instructions\n",
                  })
                }
                className="inline-flex h-8 items-center gap-1 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
              >
                <IconPlus size={13} />
                <span>新建 Skill</span>
              </button>
            </>
          ) : null}
          <button
            type="button"
            disabled={loading}
            onClick={() => load()}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-45"
          >
            <IconRefresh size={13} className={loading ? "animate-spin" : ""} />
            <span>重新扫描</span>
          </button>
        </div>
      </div>

      {notice ? (
        <div
          className={`flex items-center justify-between rounded-lg border px-4 py-2.5 text-xs ${
            notice.kind === "error"
              ? "border-destructive/40 bg-destructive/10 text-destructive"
              : "border-primary/40 bg-primary/10 text-foreground"
          }`}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-muted-foreground hover:text-foreground"
          >
            <IconClose size={12} />
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          {error}
        </div>
      ) : null}

      {tab === "mcp" ? (
        <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="t-label">本机 MCP 服务器托管（9 工具 JSON / TOML 原子写 + 探活）</h2>
              <p className="t-caption">
                编辑与删改前自动备份到数据目录并保格式原子写入；环境变量与请求头仅显示键名，不回显明文秘密
              </p>
            </div>
            <span className="t-caption num">{filteredMcp.length} 项</span>
          </div>

          {loading && !data ? (
            <div className="space-y-2.5">
              <div className="skeleton h-16 w-full" />
              <div className="skeleton h-16 w-full" />
            </div>
          ) : filteredMcp.length === 0 ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              未发现匹配的本机 MCP 服务器配置
            </div>
          ) : viewMode === "matrix" ? (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">MCP 名称 / 目标</th>
                    {writableMcpTools.map((t) => (
                      <th key={t.id} className="px-2 py-2 text-center font-medium">
                        <div className="inline-flex flex-col items-center gap-0.5">
                          <ProviderMark tool={t.id} label={t.label} size={14} />
                          <span className="max-w-[72px] truncate text-[10px]">{t.label}</span>
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/45">
                  {mcpMatrixRows.map((row) => (
                    <tr key={row.name} className="hover:bg-secondary/25">
                      <td className="max-w-[220px] py-2 pr-3">
                        <div className="truncate font-medium text-foreground">{row.name}</div>
                        <div className="truncate font-mono text-[10px] text-muted-foreground">
                          [{row.sample.transport}] {row.sample.target}
                        </div>
                      </td>
                      {writableMcpTools.map((t) => {
                        const existing = row.byTool[t.id];
                        const supportsTransport = t.mcpTransports.includes(row.sample.transport);
                        return (
                          <td key={t.id} className="px-2 py-2 text-center">
                            {existing ? (
                              <button
                                type="button"
                                disabled={effectiveReadOnly}
                                onClick={() => void handleToggleMcp(existing)}
                                title={existing.disabled ? "点击启用" : "点击禁用"}
                                className={`rounded px-2 py-0.5 text-[10px] font-medium transition-colors ${
                                  existing.disabled
                                    ? "bg-secondary text-muted-foreground hover:bg-secondary/80"
                                    : "bg-success/15 text-success hover:bg-success/25"
                                }`}
                              >
                                {existing.disabled ? "已禁用" : "✓ 启用"}
                              </button>
                            ) : supportsTransport ? (
                              <button
                                type="button"
                                disabled={effectiveReadOnly}
                                onClick={() => void handleMatrixMcpDeploy(row.sample, t.id)}
                                title={`将 ${row.name} 同步配置到 ${t.label}`}
                                className="rounded border border-dashed border-border/70 px-2 py-0.5 text-[10px] text-muted-foreground hover:border-primary/50 hover:text-foreground disabled:opacity-35"
                              >
                                + 部署
                              </button>
                            ) : (
                              <span className="text-[10px] text-muted-foreground/40">—</span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {filteredMcp.map((srv) => {
                const key = mcpKey(srv);
                const health = healthMap[key];
                const probing = probingKey === key;
                const canWrite = !effectiveReadOnly && srv.writable !== false;
                return (
                  <div
                    key={key}
                    className="flex flex-col justify-between rounded-lg border border-border/65 bg-background/40 p-3.5 text-xs"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <ProviderMark tool={srv.tool} label={srv.toolLabel} size={16} />
                          <span className="font-semibold text-foreground">{srv.name}</span>
                          <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
                            {srv.transport}
                          </span>
                          {srv.scope === "project" ? (
                            <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] text-primary">
                              项目级
                            </span>
                          ) : null}
                        </div>
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                            srv.disabled
                              ? "bg-muted text-muted-foreground"
                              : "bg-success/15 text-success"
                          }`}
                        >
                          {srv.disabled ? "已禁用" : "已启用"}
                        </span>
                      </div>

                      <div
                        className="mt-2 truncate font-mono text-[11px] text-foreground"
                        title={`${srv.target} ${srv.args.join(" ")}`}
                      >
                        {srv.target}
                        {srv.args.length > 0 ? ` ${srv.args.join(" ")}` : ""}
                      </div>

                      {srv.envKeys.length > 0 || (srv.headerKeys?.length ?? 0) > 0 ? (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {srv.envKeys.map((k) => (
                            <span
                              key={`env-${k}`}
                              className="rounded bg-secondary/75 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                            >
                              {k}=***
                            </span>
                          ))}
                          {(srv.headerKeys ?? []).map((k) => (
                            <span
                              key={`hdr-${k}`}
                              className="rounded bg-secondary/75 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                            >
                              H:{k}=***
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {health ? (
                        <div
                          className={`mt-2 rounded px-2 py-1 text-[11px] ${
                            health.ok
                              ? "bg-success/10 text-success"
                              : "bg-destructive/10 text-destructive"
                          }`}
                        >
                          {health.ok ? "✓ " : "✕ "}
                          {health.serverName ? `${health.serverName}` : health.detail}
                          {health.toolCount != null ? ` · ${health.toolCount} tools` : ""}
                          {health.latencyMs > 0 ? ` · ${health.latencyMs}ms` : ""}
                        </div>
                      ) : null}
                    </div>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2.5 text-[10px] text-muted-foreground">
                      <span className="truncate font-mono" title={srv.sourceFile}>
                        {srv.toolLabel} · {srv.sourceFile}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          disabled={probing}
                          onClick={() => handleProbeMcp(srv)}
                          className="rounded border border-border/80 bg-card px-2 py-0.5 text-[11px] text-foreground hover:bg-secondary disabled:opacity-45"
                        >
                          {probing ? "探活中..." : "探活"}
                        </button>
                        {canWrite ? (
                          <>
                            <button
                              type="button"
                              onClick={() => handleToggleMcp(srv)}
                              className="rounded border border-border/80 bg-card px-2 py-0.5 text-[11px] text-foreground hover:bg-secondary"
                            >
                              {srv.disabled ? "启用" : "禁用"}
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditMcp(srv)}
                              className="rounded border border-border/80 bg-card px-2 py-0.5 text-[11px] text-foreground hover:bg-secondary"
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteMcp(srv)}
                              className="rounded border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-[11px] text-destructive hover:bg-destructive/20"
                            >
                              删除
                            </button>
                          </>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : (
        <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h2 className="t-label">本机 Skills 技能托管（查看 / 编辑 / 跨工具分发）</h2>
              <p className="t-caption">
                覆盖 ~/.agents/skills 及 9 工具目录；内置 `.system` 目录严格只读保护，编辑与覆盖前自动备份
              </p>
            </div>
            <span className="t-caption num">{filteredSkills.length} 项</span>
          </div>

          {loading && !data ? (
            <div className="space-y-2.5">
              <div className="skeleton h-14 w-full" />
              <div className="skeleton h-14 w-full" />
            </div>
          ) : filteredSkills.length === 0 ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              未发现匹配的本机 Skill
            </div>
          ) : viewMode === "matrix" ? (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-b border-border/70 text-left text-[11px] text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">Skill 名称</th>
                    {SKILL_TOOL_OPTIONS.map((t) => (
                      <th key={t.id} className="px-1.5 py-2 text-center font-medium">
                        <span className="inline-block max-w-[68px] truncate text-[10px]">
                          {t.id === "shared" ? "Shared" : t.label}
                        </span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/45">
                  {skillMatrixRows.map((row) => (
                    <tr key={row.dirName} className="hover:bg-secondary/25">
                      <td className="max-w-[220px] py-2 pr-3">
                        <div className="truncate font-medium text-foreground">{row.name}</div>
                        <div className="truncate font-mono text-[10px] text-muted-foreground">
                          {row.dirName}
                        </div>
                      </td>
                      {SKILL_TOOL_OPTIONS.map((t) => {
                        const existing = row.byTool[t.id];
                        return (
                          <td key={t.id} className="px-1.5 py-2 text-center">
                            {existing ? (
                              <button
                                type="button"
                                onClick={() => void openSkillEditor(existing)}
                                className="rounded bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success hover:bg-success/25"
                              >
                                ✓ 已装
                              </button>
                            ) : !row.sample.readOnly ? (
                              <button
                                type="button"
                                disabled={effectiveReadOnly}
                                onClick={() => void handleMatrixSkillDeploy(row.sample, t.id)}
                                className="rounded border border-dashed border-border/70 px-1.5 py-0.5 text-[10px] text-muted-foreground hover:border-primary/50 hover:text-foreground disabled:opacity-35"
                              >
                                + 同步
                              </button>
                            ) : (
                              <span className="text-[10px] text-muted-foreground/40">—</span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
              {filteredSkills.map((sk, idx) => (
                <div
                  key={`${sk.tool}-${sk.dirName ?? sk.name}-${idx}`}
                  className="flex flex-col justify-between rounded-lg border border-border/65 bg-background/40 p-3.5 text-xs"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold text-foreground">{sk.name}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        {sk.readOnly ? (
                          <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning">
                            只读
                          </span>
                        ) : null}
                        <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          {sk.toolLabel}
                        </span>
                      </div>
                    </div>
                    <p className="mt-1.5 line-clamp-3 text-[11px] leading-relaxed text-muted-foreground">
                      {sk.description || "无描述"}
                    </p>
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/50 pt-2">
                    <span
                      className="truncate font-mono text-[10px] text-muted-foreground/80"
                      title={sk.path}
                    >
                      {sk.dirName ?? sk.name}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => openSkillEditor(sk)}
                        className="rounded border border-border/80 bg-card px-2 py-0.5 text-[11px] text-foreground hover:bg-secondary"
                      >
                        {sk.readOnly || effectiveReadOnly ? "查看" : "编辑"}
                      </button>
                      {!effectiveReadOnly && !sk.readOnly ? (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setDistributeTarget({
                                skill: sk,
                                selectedTools: [],
                                overwrite: false,
                              })
                            }
                            className="rounded border border-border/80 bg-card px-2 py-0.5 text-[11px] text-foreground hover:bg-secondary"
                          >
                            分发
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteSkill(sk)}
                            className="rounded border border-destructive/40 bg-destructive/10 px-2 py-0.5 text-[11px] text-destructive hover:bg-destructive/20"
                          >
                            删除
                          </button>
                        </>
                      ) : null}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Synced Peer Redacted Manifests (read-only discovery -> local confirmed draft) */}
      {(peerManifests?.manifests.length ?? 0) > 0 ? (
        <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="t-label">对端同步的脱敏扩展清单（只读发现，导入需本机确认并补填秘密）</h2>
              <p className="t-caption">
                来自 `.mcp-skills.json` 独立通道，不含任何对端密钥或环境变量明文；点击导入将打开本机编辑草稿
              </p>
            </div>
            <span className="t-caption num">{peerManifests?.manifests.length ?? 0} 台对端</span>
          </div>
          <div className="space-y-3">
            {peerManifests?.manifests.map((peer) => (
              <div
                key={peer.device}
                className="rounded-md border border-border/60 bg-background/40 p-3 text-xs"
              >
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-semibold text-foreground">{peer.device}</span>
                  <span className="t-caption">
                    {peer.mcpServers.length} 个 MCP · {peer.skills.length} 个 Skills
                  </span>
                </div>
                {peer.mcpServers.length > 0 ? (
                  <div className="grid gap-2 md:grid-cols-2">
                    {peer.mcpServers.map((srv) => (
                      <div
                        key={`${peer.device}-${srv.tool}-${srv.name}`}
                        className="flex items-center justify-between gap-2 rounded border border-border/50 bg-secondary/25 px-2.5 py-2"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-foreground">{srv.name}</span>
                            <span className="rounded bg-secondary px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                              {srv.toolLabel}
                            </span>
                          </div>
                          <div className="truncate font-mono text-[10px] text-muted-foreground">
                            {srv.target}
                          </div>
                          {srv.envKeys.length > 0 || srv.headerKeys.length > 0 ? (
                            <div className="mt-0.5 text-[10px] text-warning">
                              需本机补填密钥：{[...srv.envKeys, ...srv.headerKeys].join(", ")}
                            </div>
                          ) : null}
                        </div>
                        {!readOnly ? (
                          <button
                            type="button"
                            onClick={() => {
                              const existing =
                                (data?.mcpServers ?? []).find(
                                  (m) => m.tool === srv.tool && m.name === srv.name,
                                ) ?? null;
                              setPeerDiffDraft({
                                peerDevice: peer.device,
                                incoming: srv,
                                existing,
                              });
                            }}
                            className="shrink-0 rounded border border-border bg-card px-2 py-1 text-[11px] text-foreground hover:bg-secondary"
                          >
                            对比并导入
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* MCP Add/Edit Modal */}
      {mcpEditor ? (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => (!mcpSaving ? setMcpEditor(null) : undefined)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <h3 className="text-sm font-semibold text-foreground">
              {mcpEditor.isNew ? "新增 MCP 服务器" : `编辑 MCP：${mcpEditor.name}`}
            </h3>
            <div className="mt-3 space-y-3">
              <div className="grid grid-cols-2 gap-2.5">
                <label className="space-y-1">
                  <span className="text-muted-foreground">目标工具</span>
                  <select
                    disabled={!mcpEditor.isNew}
                    value={mcpEditor.tool}
                    onChange={(e) => setMcpEditor({ ...mcpEditor, tool: e.target.value })}
                    className="h-8 w-full rounded-md border border-border bg-background px-2 text-foreground disabled:opacity-60"
                  >
                    {toolCaps.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label} ({t.mcpFormat.toUpperCase()})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-muted-foreground">服务器名称</span>
                  <input
                    disabled={!mcpEditor.isNew}
                    type="text"
                    value={mcpEditor.name}
                    onChange={(e) => setMcpEditor({ ...mcpEditor, name: e.target.value })}
                    placeholder="例如 context7 / github"
                    className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-foreground disabled:opacity-60"
                  />
                </label>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <label className="space-y-1">
                  <span className="text-muted-foreground">作用域</span>
                  <select
                    disabled={!mcpEditor.isNew}
                    value={mcpEditor.scope}
                    onChange={(e) =>
                      setMcpEditor({
                        ...mcpEditor,
                        scope: e.target.value === "project" ? "project" : "global",
                      })
                    }
                    className="h-8 w-full rounded-md border border-border bg-background px-2 text-foreground disabled:opacity-60"
                  >
                    <option value="global">全局配置</option>
                    {authorizedProjects.length > 0 &&
                    ["claude-code", "cursor", "codex"].includes(mcpEditor.tool) ? (
                      <option value="project">已授权项目工作区</option>
                    ) : null}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-muted-foreground">传输协议</span>
                  <select
                    value={mcpEditor.transport}
                    onChange={(e) =>
                      setMcpEditor({
                        ...mcpEditor,
                        transport: e.target.value as "stdio" | "http" | "sse",
                      })
                    }
                    className="h-8 w-full rounded-md border border-border bg-background px-2 text-foreground"
                  >
                    {(editorToolCap?.mcpTransports ?? ["stdio", "http", "sse"]).map((tr) => (
                      <option key={tr} value={tr}>
                        {tr.toUpperCase()}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              {mcpEditor.scope === "project" ? (
                <label className="block space-y-1">
                  <span className="text-muted-foreground">已授权本地工作区</span>
                  <select
                    disabled={!mcpEditor.isNew}
                    value={mcpEditor.projectPath}
                    onChange={(e) => setMcpEditor({ ...mcpEditor, projectPath: e.target.value })}
                    className="h-8 w-full rounded-md border border-border bg-background px-2 font-mono text-[11px] text-foreground disabled:opacity-60"
                  >
                    {authorizedProjects.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}

              <label className="block space-y-1">
                <span className="text-muted-foreground">
                  {mcpEditor.transport === "stdio" ? "启动命令" : "服务 URL（http:// 或 https://）"}
                </span>
                <input
                  type="text"
                  value={mcpEditor.target}
                  onChange={(e) => setMcpEditor({ ...mcpEditor, target: e.target.value })}
                  placeholder={mcpEditor.transport === "stdio" ? "npx" : "https://mcp.example.com/mcp"}
                  className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-foreground"
                />
              </label>

              {mcpEditor.transport === "stdio" ? (
                <label className="block space-y-1">
                  <span className="text-muted-foreground">启动参数（空格分隔）</span>
                  <input
                    type="text"
                    value={mcpEditor.argsText}
                    onChange={(e) => setMcpEditor({ ...mcpEditor, argsText: e.target.value })}
                    placeholder="-y @modelcontextprotocol/server-filesystem /path"
                    className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-foreground"
                  />
                </label>
              ) : null}

              {(mcpEditor.transport === "stdio"
                ? mcpEditor.preservedEnvKeys
                : mcpEditor.preservedHeaderKeys
              ).length > 0 ? (
                <div className="rounded-md border border-border/70 bg-secondary/35 p-2.5">
                  <div className="mb-1 text-[11px] text-muted-foreground">
                    已保留的原有秘密键（勾选保留；如需更新请在下方重新填写 `KEY=VALUE`）：
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(mcpEditor.transport === "stdio"
                      ? mcpEditor.preservedEnvKeys
                      : mcpEditor.preservedHeaderKeys
                    ).map((k) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => {
                          if (mcpEditor.transport === "stdio") {
                            setMcpEditor({
                              ...mcpEditor,
                              preservedEnvKeys: mcpEditor.preservedEnvKeys.filter((x) => x !== k),
                            });
                          } else {
                            setMcpEditor({
                              ...mcpEditor,
                              preservedHeaderKeys: mcpEditor.preservedHeaderKeys.filter(
                                (x) => x !== k,
                              ),
                            });
                          }
                        }}
                        title="点击移除该保留键"
                        className="inline-flex items-center gap-1 rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-foreground hover:bg-destructive/15 hover:text-destructive"
                      >
                        <span>{k}=***</span>
                        <IconClose size={10} />
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              <label className="block space-y-1">
                <span className="text-muted-foreground">
                  {mcpEditor.transport === "stdio"
                    ? "新增/覆盖环境变量（每行 KEY=VALUE，不回显）"
                    : "新增/覆盖 HTTP 请求头（每行 Header=Value，不回显）"}
                </span>
                <textarea
                  rows={3}
                  value={mcpEditor.kvLines}
                  onChange={(e) => setMcpEditor({ ...mcpEditor, kvLines: e.target.value })}
                  placeholder={
                    mcpEditor.transport === "stdio"
                      ? "API_KEY=sk-..."
                      : "Authorization=Bearer ..."
                  }
                  className="w-full rounded-md border border-border bg-background p-2 font-mono text-[11px] text-foreground"
                />
              </label>
            </div>

            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={mcpSaving}
                onClick={() => setMcpEditor(null)}
                className="h-8 rounded-md border border-border px-3 text-foreground hover:bg-secondary"
              >
                取消
              </button>
              <button
                type="button"
                disabled={mcpSaving || !mcpEditor.name.trim() || !mcpEditor.target.trim()}
                onClick={handleSaveMcp}
                className="h-8 rounded-md bg-primary px-3 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
              >
                {mcpSaving ? "保存中..." : "备份并保存"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Confirm Delete MCP Modal */}
      {confirmDeleteMcp ? (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setConfirmDeleteMcp(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <h3 className="text-sm font-semibold text-foreground">确认删除 MCP 服务器？</h3>
            <p className="mt-2 text-muted-foreground">
              将从 <span className="font-mono text-foreground">{confirmDeleteMcp.sourceFile}</span>{" "}
              中移除 <span className="font-semibold text-foreground">{confirmDeleteMcp.name}</span>
              （写入前会自动备份原文件）。
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteMcp(null)}
                className="h-8 rounded-md border border-border px-3 text-foreground hover:bg-secondary"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleDeleteMcp}
                className="h-8 rounded-md bg-destructive px-3 font-medium text-destructive-foreground hover:opacity-90"
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Skill View / Edit Modal */}
      {skillEditor ? (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => (!skillSaving ? setSkillEditor(null) : undefined)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <h3 className="text-sm font-semibold text-foreground">
              {skillEditor.isNew
                ? "新建 Skill (SKILL.md)"
                : skillEditor.readOnly
                  ? `查看只读 Skill：${skillEditor.dirName}`
                  : `编辑 Skill：${skillEditor.dirName}`}
            </h3>
            {skillEditor.isNew ? (
              <div className="mt-3 grid grid-cols-2 gap-2.5">
                <label className="space-y-1">
                  <span className="text-muted-foreground">安装位置</span>
                  <select
                    value={skillEditor.tool}
                    onChange={(e) => setSkillEditor({ ...skillEditor, tool: e.target.value })}
                    className="h-8 w-full rounded-md border border-border bg-background px-2 text-foreground"
                  >
                    {SKILL_TOOL_OPTIONS.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-muted-foreground">目录标识（英文/数字/连字符）</span>
                  <input
                    type="text"
                    value={skillEditor.dirName}
                    onChange={(e) => setSkillEditor({ ...skillEditor, dirName: e.target.value })}
                    placeholder="my-review-skill"
                    className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-foreground"
                  />
                </label>
              </div>
            ) : null}
            <textarea
              readOnly={skillEditor.readOnly}
              rows={16}
              value={skillEditor.content}
              onChange={(e) => setSkillEditor({ ...skillEditor, content: e.target.value })}
              className="mt-3 flex-1 rounded-md border border-border bg-background p-3 font-mono text-[11px] leading-relaxed text-foreground outline-none focus:border-primary"
            />
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={skillSaving}
                onClick={() => setSkillEditor(null)}
                className="h-8 rounded-md border border-border px-3 text-foreground hover:bg-secondary"
              >
                {skillEditor.readOnly ? "关闭" : "取消"}
              </button>
              {!skillEditor.readOnly ? (
                <button
                  type="button"
                  disabled={skillSaving || !skillEditor.dirName.trim()}
                  onClick={handleSaveSkill}
                  className="h-8 rounded-md bg-primary px-3 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
                >
                  {skillSaving ? "保存中..." : "备份并保存"}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {/* Skill Distribute Modal */}
      {distributeTarget ? (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setDistributeTarget(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <h3 className="text-sm font-semibold text-foreground">
              跨工具分发 Skill：{distributeTarget.skill.name}
            </h3>
            <p className="mt-1 text-muted-foreground">
              从 {distributeTarget.skill.toolLabel} 复制到所选工具的 skills 目录（不含符号链接）：
            </p>
            <div className="mt-3 grid grid-cols-2 gap-1.5">
              {SKILL_TOOL_OPTIONS.filter((t) => t.id !== distributeTarget.skill.tool).map((t) => {
                const checked = distributeTarget.selectedTools.includes(t.id);
                return (
                  <label
                    key={t.id}
                    className="flex cursor-pointer items-center gap-2 rounded border border-border/70 bg-secondary/25 px-2.5 py-1.5"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        const next = e.target.checked
                          ? [...distributeTarget.selectedTools, t.id]
                          : distributeTarget.selectedTools.filter((x) => x !== t.id);
                        setDistributeTarget({ ...distributeTarget, selectedTools: next });
                      }}
                    />
                    <span className="text-foreground">{t.label}</span>
                  </label>
                );
              })}
            </div>
            <label className="mt-3 flex items-center gap-2 text-muted-foreground">
              <input
                type="checkbox"
                checked={distributeTarget.overwrite}
                onChange={(e) =>
                  setDistributeTarget({ ...distributeTarget, overwrite: e.target.checked })
                }
              />
              <span>若目标已存在同名 Skill，先备份再覆盖</span>
            </label>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDistributeTarget(null)}
                className="h-8 rounded-md border border-border px-3 text-foreground hover:bg-secondary"
              >
                取消
              </button>
              <button
                type="button"
                disabled={distributeTarget.selectedTools.length === 0}
                onClick={handleDistributeSkill}
                className="h-8 rounded-md bg-primary px-3 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
              >
                确认分发
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Import Local Skill Directory Modal */}
      {importSkillModal ? (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setImportSkillModal(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md space-y-3 rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <h3 className="text-sm font-semibold text-foreground">从本地目录导入 Skill</h3>
            <p className="text-muted-foreground">
              输入包含 <code className="font-mono">SKILL.md</code> 的本地目录绝对路径，将安全复制到目标工具技能库（拒绝符号链接）。
            </p>
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground">源目录绝对路径</span>
              <input
                type="text"
                value={importSkillModal.sourcePath}
                onChange={(e) =>
                  setImportSkillModal((p) => (p ? { ...p, sourcePath: e.target.value } : p))
                }
                placeholder="如 D:\skills\my-skill 或 /Users/me/skills/my-skill"
                className="h-8 rounded-md border border-border/80 bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary"
              />
            </label>
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">目标工具库</span>
                <select
                  value={importSkillModal.targetTool}
                  onChange={(e) =>
                    setImportSkillModal((p) => (p ? { ...p, targetTool: e.target.value } : p))
                  }
                  className="h-8 rounded-md border border-border/80 bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
                >
                  {SKILL_TOOL_OPTIONS.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">自定义目录名（留空沿用源目录名）</span>
                <input
                  type="text"
                  value={importSkillModal.dirName}
                  onChange={(e) =>
                    setImportSkillModal((p) => (p ? { ...p, dirName: e.target.value } : p))
                  }
                  className="h-8 rounded-md border border-border/80 bg-background px-2 font-mono text-xs text-foreground outline-none focus:border-primary"
                />
              </label>
            </div>
            <label className="flex items-center gap-2 text-muted-foreground">
              <input
                type="checkbox"
                checked={importSkillModal.overwrite}
                onChange={(e) =>
                  setImportSkillModal((p) => (p ? { ...p, overwrite: e.target.checked } : p))
                }
              />
              <span>若目标已存在则备份并覆盖</span>
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setImportSkillModal(null)}
                className="h-8 rounded-md border border-border px-3 text-foreground hover:bg-secondary"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!importSkillModal.sourcePath.trim()}
                onClick={() => void handleImportSkillDir()}
                className="h-8 rounded-md bg-primary px-3 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
              >
                确认导入
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Peer Manifest Diff Preview Modal */}
      {peerDiffDraft ? (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setPeerDiffDraft(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl space-y-3 rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-foreground">
                对端清单 Diff 预览：{peerDiffDraft.incoming.name}（来自 {peerDiffDraft.peerDevice}）
              </h3>
              <button
                type="button"
                onClick={() => setPeerDiffDraft(null)}
                className="text-muted-foreground hover:text-foreground"
              >
                <IconClose size={14} />
              </button>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-md border border-border/70 bg-secondary/25 p-3">
                <div className="mb-1.5 font-medium text-muted-foreground">本机当前配置</div>
                {peerDiffDraft.existing ? (
                  <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] text-foreground">
                    {JSON.stringify(
                      {
                        tool: peerDiffDraft.existing.tool,
                        transport: peerDiffDraft.existing.transport,
                        target: peerDiffDraft.existing.target,
                        args: peerDiffDraft.existing.args,
                        envKeys: peerDiffDraft.existing.envKeys,
                        headerKeys: peerDiffDraft.existing.headerKeys,
                        disabled: peerDiffDraft.existing.disabled,
                      },
                      null,
                      2,
                    )}
                  </pre>
                ) : (
                  <div className="py-6 text-center text-muted-foreground">
                    本机尚未配置此 MCP（将新增）
                  </div>
                )}
              </div>
              <div className="rounded-md border border-primary/40 bg-primary/8 p-3">
                <div className="mb-1.5 font-medium text-primary">对端即将导入（脱敏）</div>
                <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] text-foreground">
                  {JSON.stringify(
                    {
                      tool: peerDiffDraft.incoming.tool,
                      transport: peerDiffDraft.incoming.transport,
                      target: peerDiffDraft.incoming.target,
                      args: peerDiffDraft.incoming.args,
                      envKeys: peerDiffDraft.incoming.envKeys,
                      headerKeys: peerDiffDraft.incoming.headerKeys,
                      disabled: peerDiffDraft.incoming.disabled,
                    },
                    null,
                    2,
                  )}
                </pre>
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setPeerDiffDraft(null)}
                className="h-8 rounded-md border border-border px-3 text-foreground hover:bg-secondary"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  const srv = peerDiffDraft.incoming;
                  const existing = peerDiffDraft.existing;
                  setPeerDiffDraft(null);
                  setMcpEditor({
                    isNew: !existing,
                    tool: srv.tool,
                    name: srv.name,
                    scope: "global",
                    projectPath: "",
                    transport:
                      srv.transport === "http" || srv.transport === "sse"
                        ? srv.transport
                        : "stdio",
                    target: srv.target,
                    argsText: srv.args.join(" "),
                    preservedEnvKeys: existing ? [...existing.envKeys] : [],
                    preservedHeaderKeys: existing ? [...(existing.headerKeys ?? [])] : [],
                    kvLines: [
                      ...srv.envKeys.map((k) => `${k}=`),
                      ...srv.headerKeys.map((k) => `${k}=`),
                    ].join("\n"),
                    disabled: srv.disabled,
                  });
                }}
                className="h-8 rounded-md bg-primary px-3 font-medium text-primary-foreground hover:opacity-90"
              >
                继续编辑并补填密钥 →
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Confirm Delete Skill Modal */}
      {confirmDeleteSkill ? (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setConfirmDeleteSkill(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <h3 className="text-sm font-semibold text-foreground">确认删除 Skill？</h3>
            <p className="mt-2 text-muted-foreground">
              将删除 <span className="font-semibold text-foreground">{confirmDeleteSkill.toolLabel}</span>{" "}
              下的 <span className="font-mono text-foreground">{confirmDeleteSkill.dirName ?? confirmDeleteSkill.name}</span>{" "}
              目录（删除前自动备份 SKILL.md）。
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteSkill(null)}
                className="h-8 rounded-md border border-border px-3 text-foreground hover:bg-secondary"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleDeleteSkill}
                className="h-8 rounded-md bg-destructive px-3 font-medium text-destructive-foreground hover:opacity-90"
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
