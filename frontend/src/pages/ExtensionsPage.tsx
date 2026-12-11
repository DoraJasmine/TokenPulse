import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ExtensionsInventory,
  McpHealthResult,
  McpServerEntry,
  SkillDetail,
  SkillEntry,
  ToolExtensionCapabilities,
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
import { ProviderMark } from "../components/ProviderMark";
import { Switch } from "../components/Switch";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconEdit,
  IconFolder,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTrash,
} from "../components/Icons";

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
  skills: {
    tool: string;
    toolLabel: string;
    dirName: string;
    name: string;
    description?: string | null;
  }[];
}

interface SavedPeerManifests {
  lastSync: string | null;
  error: string | null;
  manifests: PeerManifestFile[];
}

type ExtTab = "mcp" | "skills";
type McpScopeFilter = "all" | "global" | "project";
type SkillScopeFilter = "all" | "global" | "plugin";

const SKILL_APPS: { id: string; label: string }[] = [
  { id: "shared", label: "Shared" },
  { id: "claude-code", label: "Claude" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini" },
  { id: "kimi-code", label: "Kimi" },
  { id: "dsh", label: "dsh" },
  { id: "omp", label: "OMP" },
  { id: "zcode", label: "ZCode" },
  { id: "antigravity", label: "Agy" },
  { id: "cursor", label: "Cursor" },
];

const SHORT_TOOL_LABEL: Record<string, string> = {
  "claude-code": "Claude",
  codex: "Codex",
  gemini: "Gemini",
  "kimi-code": "Kimi",
  dsh: "dsh",
  omp: "OMP",
  zcode: "ZCode",
  antigravity: "Agy",
  cursor: "Cursor",
  shared: "Shared",
};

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

interface McpMatrixRow {
  key: string;
  name: string;
  scope: "global" | "project";
  projectPath: string;
  sample: McpServerEntry;
  byTool: Record<string, McpServerEntry>;
}

interface SkillMatrixRow {
  dirName: string;
  name: string;
  description: string | null;
  sample: SkillEntry;
  byTool: Record<string, SkillEntry>;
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
    if (key && val) out[key] = val;
  }
  return out;
}

function projectBaseName(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

function AppMatrixHeaderCell({
  id,
  label,
  count,
  present = true,
  title,
}: {
  id: string;
  label: string;
  count: number;
  present?: boolean;
  title?: string;
}) {
  return (
    <th
      scope="col"
      className="min-w-[4.75rem] border-b border-border px-2 py-2 text-center text-xs font-medium text-muted-foreground"
      title={title || label}
    >
      <div className="inline-flex flex-col items-center justify-center gap-1">
        <span className={`inline-flex items-center justify-center ${!present ? "opacity-45" : ""}`}>
          <ProviderMark tool={id} label={label} size={15} />
        </span>
        <span className="t-micro whitespace-nowrap leading-none">
          {SHORT_TOOL_LABEL[id] ?? label}
        </span>
        <span className="num t-caption font-medium leading-none">{count}</span>
      </div>
    </th>
  );
}

export function ExtensionsPage({
  readOnly = false,
  initialSection = "mcp",
  onSectionChange,
}: ExtensionsPageProps) {
  const [tab, setTabState] = useState<ExtTab>(initialSection);
  const [search, setSearch] = useState("");
  const [mcpScope, setMcpScope] = useState<McpScopeFilter>("all");
  const [skillScope, setSkillScope] = useState<SkillScopeFilter>("all");
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());
  const [activePeer, setActivePeer] = useState<string>("");
  const [remotePeers, setRemotePeers] = useState<string[]>([]);
  const [data, setData] = useState<ExtensionsInventory | null>(null);
  const [peerManifests, setPeerManifests] = useState<SavedPeerManifests | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const [healthMap, setHealthMap] = useState<Record<string, McpHealthResult>>({});
  const [probingKey, setProbingKey] = useState<string | null>(null);

  const [mcpEditor, setMcpEditor] = useState<McpEditorState | null>(null);
  const [mcpSaving, setMcpSaving] = useState(false);
  const [confirmDeleteMcp, setConfirmDeleteMcp] = useState<McpMatrixRow | null>(null);

  const [skillEditor, setSkillEditor] = useState<{
    isNew: boolean;
    tool: string;
    dirName: string;
    readOnly: boolean;
    content: string;
  } | null>(null);
  const [skillSaving, setSkillSaving] = useState(false);
  const [confirmDeleteSkill, setConfirmDeleteSkill] = useState<SkillEntry | null>(null);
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
  const loadSeqRef = useRef(0);

  useEffect(() => {
    setTabState(initialSection);
  }, [initialSection]);

  useEffect(() => {
    const hasModal =
      Boolean(mcpEditor) ||
      Boolean(confirmDeleteMcp) ||
      Boolean(skillEditor) ||
      Boolean(importSkillModal) ||
      Boolean(peerDiffDraft) ||
      Boolean(confirmDeleteSkill);
    if (!hasModal) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (confirmDeleteMcp) setConfirmDeleteMcp(null);
      else if (confirmDeleteSkill) setConfirmDeleteSkill(null);
      else if (peerDiffDraft) setPeerDiffDraft(null);
      else if (importSkillModal) setImportSkillModal(null);
      else if (mcpEditor && !mcpSaving) setMcpEditor(null);
      else if (skillEditor && !skillSaving) setSkillEditor(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    mcpEditor,
    mcpSaving,
    confirmDeleteMcp,
    skillEditor,
    skillSaving,
    importSkillModal,
    peerDiffDraft,
    confirmDeleteSkill,
  ]);

  const setTab = (next: ExtTab) => {
    setTabState(next);
    onSectionChange?.(next);
  };

  const load = (peerOverride?: string) => {
    const targetPeer = peerOverride !== undefined ? peerOverride : activePeer;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    const req = targetPeer
      ? fetchJson<ExtensionsInventory>(
          `/api/remote-node/peer/${encodeURIComponent(targetPeer)}/extensions`,
        )
      : fetchExtensions();
    req
      .then((res) => {
        if (loadSeqRef.current !== seq) return;
        setData(res);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (loadSeqRef.current !== seq) return;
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
      .then((res) => {
        if (loadSeqRef.current === seq) setPeerManifests(res);
      })
      .catch(() => {});
    fetchJson<{ peers?: { device: string }[] }>("/api/remote-node")
      .then((res) => {
        if (loadSeqRef.current === seq) {
          setRemotePeers((res.peers ?? []).map((p) => p.device).filter(Boolean));
        }
      })
      .catch(() => {});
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

  const toolCaps: ToolExtensionCapabilities[] = useMemo(() => data?.tools ?? [], [data]);
  const writableMcpTools = useMemo(
    () => toolCaps.filter((c) => c.mcpWritable),
    [toolCaps],
  );
  const installedToolSet = useMemo(() => {
    const set = new Set<string>(["shared"]);
    for (const c of toolCaps) {
      if (c.installed) set.add(c.id);
    }
    return set;
  }, [toolCaps]);
  const authorizedProjects = data?.authorizedProjects ?? [];

  const q = search.trim().toLowerCase();

  // Build deduplicated MCP rows separated into Global vs Project-scoped
  const { globalMcpRows, projectMcpGroups, totalProjectMcp } = useMemo(() => {
    const globalMap = new Map<string, McpMatrixRow>();
    const projectMap = new Map<string, Map<string, McpMatrixRow>>();

    for (const srv of data?.mcpServers ?? []) {
      const isProject = srv.scope === "project" && Boolean(srv.projectPath);
      if (q) {
        const hit =
          srv.name.toLowerCase().includes(q) ||
          srv.target.toLowerCase().includes(q) ||
          srv.toolLabel.toLowerCase().includes(q) ||
          (srv.projectPath ?? "").toLowerCase().includes(q);
        if (!hit) continue;
      }
      if (isProject) {
        const pPath = srv.projectPath!;
        let bucket = projectMap.get(pPath);
        if (!bucket) {
          bucket = new Map();
          projectMap.set(pPath, bucket);
        }
        let row = bucket.get(srv.name);
        if (!row) {
          row = {
            key: `project:${pPath}:${srv.name}`,
            name: srv.name,
            scope: "project",
            projectPath: pPath,
            sample: srv,
            byTool: {},
          };
          bucket.set(srv.name, row);
        }
        row.byTool[srv.tool] = srv;
      } else {
        let row = globalMap.get(srv.name);
        if (!row) {
          row = {
            key: `global:${srv.name}`,
            name: srv.name,
            scope: "global",
            projectPath: "",
            sample: srv,
            byTool: {},
          };
          globalMap.set(srv.name, row);
        }
        row.byTool[srv.tool] = srv;
      }
    }

    const globalRows = [...globalMap.values()].sort((a, b) => a.name.localeCompare(b.name));
    const groups = [...projectMap.entries()]
      .map(([projectPath, map]) => ({
        projectPath,
        projectName: projectBaseName(projectPath),
        items: [...map.values()].sort((a, b) => a.name.localeCompare(b.name)),
      }))
      .sort((a, b) => a.projectName.localeCompare(b.projectName));
    const totalProj = groups.reduce((sum, g) => sum + g.items.length, 0);
    return { globalMcpRows: globalRows, projectMcpGroups: groups, totalProjectMcp: totalProj };
  }, [data, q]);

  // Build deduplicated Skills rows separated into Global (editable) vs Read-only Plugin/Command discovery
  const { globalSkillRows, pluginSkills } = useMemo(() => {
    const globalMap = new Map<string, SkillMatrixRow>();
    const plugins: SkillEntry[] = [];

    for (const sk of data?.skills ?? []) {
      if (q) {
        const hit =
          sk.name.toLowerCase().includes(q) ||
          (sk.dirName ?? "").toLowerCase().includes(q) ||
          (sk.description ?? "").toLowerCase().includes(q) ||
          sk.toolLabel.toLowerCase().includes(q);
        if (!hit) continue;
      }
      if (sk.readOnly) {
        plugins.push(sk);
        continue;
      }
      const key = sk.dirName ?? sk.name;
      let row = globalMap.get(key);
      if (!row) {
        row = {
          dirName: key,
          name: sk.name,
          description: sk.description ?? null,
          sample: sk,
          byTool: {},
        };
        globalMap.set(key, row);
      }
      if (!row.description && sk.description) row.description = sk.description;
      row.byTool[sk.tool] = sk;
    }

    return {
      globalSkillRows: [...globalMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
      pluginSkills: plugins,
    };
  }, [data, q]);

  const openNewMcp = (scope: "global" | "project" = "global", projectPath = "") => {
    const defaultTool = writableMcpTools.find((t) => t.installed)?.id ?? "claude-code";
    setMcpEditor({
      isNew: true,
      tool: defaultTool,
      name: "",
      scope,
      projectPath: projectPath || (scope === "project" ? authorizedProjects[0] ?? "" : ""),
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
      const kv = parseKvLines(mcpEditor.kvLines);
      const isStdio = mcpEditor.transport === "stdio";
      await upsertMcpServer({
        tool: mcpEditor.tool,
        name: mcpEditor.name.trim(),
        scope: mcpEditor.scope,
        projectPath: mcpEditor.scope === "project" ? mcpEditor.projectPath.trim() : undefined,
        transport: mcpEditor.transport,
        target: mcpEditor.target.trim(),
        args: isStdio
          ? mcpEditor.argsText
              .split(/\s+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
        env: isStdio ? kv : {},
        headers: isStdio ? {} : kv,
        preserveEnvKeys: mcpEditor.preservedEnvKeys,
        preserveHeaderKeys: mcpEditor.preservedHeaderKeys,
        disabled: mcpEditor.disabled,
      });
      setNotice({ kind: "ok", text: `已备份并保存 MCP「${mcpEditor.name.trim()}」` });
      setMcpEditor(null);
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `保存 MCP 失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setMcpSaving(false);
    }
  };

  const handleSwitchMcpApp = async (
    row: McpMatrixRow,
    toolCap: ToolExtensionCapabilities,
    nextChecked: boolean,
  ) => {
    if (effectiveReadOnly) return;
    const cellKey = `${row.key}:${toolCap.id}`;
    setBusyKey(cellKey);
    setNotice(null);
    const existing = row.byTool[toolCap.id];
    try {
      if (existing) {
        await toggleMcpServer({
          tool: existing.tool,
          name: existing.name,
          scope: existing.scope,
          projectPath: existing.projectPath,
          disabled: !nextChecked,
        });
        setNotice({
          kind: "ok",
          text: `${nextChecked ? "已启用" : "已禁用"} ${toolCap.label} 中的 MCP「${row.name}」`,
        });
      } else if (nextChecked) {
        await upsertMcpServer({
          tool: toolCap.id,
          name: row.name,
          scope: row.scope,
          projectPath: row.scope === "project" ? row.projectPath : undefined,
          transport:
            row.sample.transport === "http" || row.sample.transport === "sse"
              ? row.sample.transport
              : "stdio",
          target: row.sample.target,
          args: row.sample.args,
          disabled: false,
        });
        setNotice({
          kind: "ok",
          text: `已将 MCP「${row.name}」启用并写入 ${toolCap.label}${
            row.sample.envKeys.length > 0 || (row.sample.headerKeys?.length ?? 0) > 0
              ? "（若依赖密钥请点击编辑补填环境变量/请求头）"
              : ""
          }`,
        });
      }
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `切换失败：${err instanceof Error ? err.message : "目标工具不支持或配置不可写"}`,
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleDeleteMcpRow = async () => {
    if (!confirmDeleteMcp) return;
    setNotice(null);
    const targets = Object.values(confirmDeleteMcp.byTool).filter((s) => s.writable !== false);
    try {
      for (const srv of targets) {
        await deleteMcpServer({
          tool: srv.tool,
          name: srv.name,
          scope: srv.scope,
          projectPath: srv.projectPath,
          confirm: true,
        });
      }
      setNotice({ kind: "ok", text: `已从 ${targets.length} 个工具移除 MCP「${confirmDeleteMcp.name}」` });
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

  const handleSwitchSkillApp = async (
    row: SkillMatrixRow,
    targetToolId: string,
    nextChecked: boolean,
  ) => {
    if (effectiveReadOnly) return;
    const existing = row.byTool[targetToolId];
    if (!nextChecked) {
      if (existing && !existing.readOnly) {
        setConfirmDeleteSkill(existing);
      }
      return;
    }
    const cellKey = `skill:${row.dirName}:${targetToolId}`;
    setBusyKey(cellKey);
    setNotice(null);
    try {
      await distributeSkill({
        sourceTool: row.sample.tool,
        dirName: row.dirName,
        targetTools: [targetToolId],
        overwrite: true,
      });
      setNotice({
        kind: "ok",
        text: `已将 Skill「${row.name}」启用并同步到 ${SHORT_TOOL_LABEL[targetToolId] ?? targetToolId}`,
      });
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `同步 Skill 失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setBusyKey(null);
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
        content: `# ${sk.name}\n\n${sk.description || "（远端只读视图仅展示摘要元数据）"}`,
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
        text: `保存失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    } finally {
      setSkillSaving(false);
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
      setNotice({
        kind: "ok",
        text: `已从 ${confirmDeleteSkill.toolLabel} 移除 Skill「${confirmDeleteSkill.name}」`,
      });
      setConfirmDeleteSkill(null);
      load();
    } catch (err: unknown) {
      setNotice({
        kind: "error",
        text: `删除失败：${err instanceof Error ? err.message : "未知错误"}`,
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

  const renderMcpMatrix = (rows: McpMatrixRow[], emptyText: string) => {
    const colCounts: Record<string, number> = {};
    for (const c of writableMcpTools) colCounts[c.id] = 0;
    for (const row of rows) {
      for (const c of writableMcpTools) {
        const entry = row.byTool[c.id];
        if (entry && !entry.disabled) colCounts[c.id] += 1;
      }
    }

    return (
      <div className="max-w-full overflow-x-auto border-t border-border/60 bg-card">
        <table className="w-full border-separate border-spacing-0 text-xs">
          <thead>
            <tr className="bg-secondary/75">
              <th
                scope="col"
                className="sticky left-0 z-[2] min-w-[16rem] border-b border-border bg-secondary/95 px-4 py-2 text-left text-xs font-medium text-muted-foreground"
              >
                MCP 服务器
              </th>
              {writableMcpTools.map((c) => (
                <AppMatrixHeaderCell
                  key={c.id}
                  id={c.id}
                  label={c.label}
                  count={colCounts[c.id] ?? 0}
                  present={c.installed}
                  title={c.mcpConfigPath || c.label}
                />
              ))}
              <th
                scope="col"
                className="min-w-[6.5rem] border-b border-border px-3 py-2 text-right text-xs font-medium text-muted-foreground"
              >
                操作
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td
                  colSpan={2 + writableMcpTools.length}
                  className="px-4 py-8 text-center text-xs text-muted-foreground"
                >
                  {emptyText}
                </td>
              </tr>
            ) : (
              rows.map((row) => {
                const enabledAny = writableMcpTools.some(
                  (c) => row.byTool[c.id] && !row.byTool[c.id].disabled,
                );
                const probeKey = mcpKey(row.sample);
                const health = healthMap[probeKey];
                const dotColor = health
                  ? health.ok
                    ? "bg-success"
                    : "bg-destructive"
                  : enabledAny
                    ? "bg-success"
                    : "bg-muted-foreground/45";
                const summaryLine =
                  row.sample.args.length > 0
                    ? `${row.sample.target} ${row.sample.args.join(" ")}`
                    : row.sample.target;

                return (
                  <tr
                    key={row.key}
                    className="group transition-colors hover:bg-secondary/35"
                  >
                    <th
                      scope="row"
                      className="sticky left-0 z-[1] max-w-[24rem] border-b border-border/60 bg-card px-4 py-2.5 text-left font-normal shadow-[1px_0_0_0_hsl(var(--border)/0.6)] transition-colors group-hover:bg-secondary/35"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} />
                        <span className="truncate text-sm font-medium text-foreground">
                          {row.name}
                        </span>
                        <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {row.sample.transport}
                        </span>
                        {!enabledAny ? (
                          <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            已停用
                          </span>
                        ) : null}
                        {health ? (
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-medium num ${
                              health.ok
                                ? "bg-success/15 text-success"
                                : "bg-warning/15 text-warning"
                            }`}
                          >
                            {health.ok
                              ? `就绪 ${health.latencyMs}ms${health.toolCount != null ? ` · ${health.toolCount} tools` : ""}`
                              : health.detail || "不可达"}
                          </span>
                        ) : null}
                      </div>
                      <div
                        className="mt-1 truncate pl-4 font-mono text-[11px] text-muted-foreground"
                        title={summaryLine}
                      >
                        {summaryLine}
                      </div>
                    </th>

                    {writableMcpTools.map((c) => {
                      const entry = row.byTool[c.id];
                      const checked = Boolean(entry && !entry.disabled);
                      const supports = c.mcpTransports.includes(row.sample.transport);
                      const cellBusy = busyKey === `${row.key}:${c.id}`;
                      return (
                        <td
                          key={c.id}
                          className="border-b border-border/60 px-2 py-2.5 text-center align-middle"
                        >
                          <Switch
                            checked={checked}
                            disabled={
                              effectiveReadOnly ||
                              cellBusy ||
                              !supports ||
                              (!entry && row.scope !== "project" && !c.installed)
                            }
                            onCheckedChange={(v) => void handleSwitchMcpApp(row, c, v)}
                            aria-label={`${row.name} → ${c.label}`}
                            title={
                              !supports
                                ? `${c.label} 不支持 ${row.sample.transport}`
                                : checked
                                  ? `点击在 ${c.label} 停用`
                                  : `点击在 ${c.label} 启用`
                            }
                          />
                        </td>
                      );
                    })}

                    <td className="border-b border-border/60 px-3 py-2.5 text-right align-middle">
                      <div className="inline-flex items-center justify-end gap-1">
                        {!activePeer ? (
                          <button
                            type="button"
                            disabled={probingKey === probeKey}
                            onClick={() => void handleProbeMcp(row.sample)}
                            title="探测真实连通性 (JSON-RPC / HTTP)"
                            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-45"
                          >
                            <IconRefresh
                              size={13}
                              className={probingKey === probeKey ? "icon-spin text-primary" : ""}
                            />
                          </button>
                        ) : null}
                        {!effectiveReadOnly ? (
                          <>
                            <button
                              type="button"
                              onClick={() => openEditMcp(row.sample)}
                              title="编辑配置"
                              aria-label={`编辑 ${row.name}`}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                            >
                              <IconEdit size={13} />
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteMcp(row)}
                              title="删除此 MCP"
                              aria-label={`删除 ${row.name}`}
                              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-destructive/80 transition-colors hover:bg-destructive/15 hover:text-destructive"
                            >
                              <IconTrash size={13} />
                            </button>
                          </>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    );
  };

  const renderSkillsMatrix = (rows: SkillMatrixRow[]) => {
    const colCounts: Record<string, number> = {};
    for (const a of SKILL_APPS) colCounts[a.id] = 0;
    for (const row of rows) {
      for (const a of SKILL_APPS) {
        if (row.byTool[a.id]) colCounts[a.id] += 1;
      }
    }

    return (
      <div className="max-w-full overflow-x-auto border-t border-border/60 bg-card">
        <table className="w-full border-separate border-spacing-0 text-xs">
          <thead>
            <tr className="bg-secondary/75">
              <th
                scope="col"
                className="sticky left-0 z-[2] min-w-[16rem] border-b border-border bg-secondary/95 px-4 py-2 text-left text-xs font-medium text-muted-foreground"
              >
                Skill 技能
              </th>
              {SKILL_APPS.map((a) => (
                <AppMatrixHeaderCell
                  key={a.id}
                  id={a.id}
                  label={a.label}
                  count={colCounts[a.id] ?? 0}
                  present={installedToolSet.has(a.id)}
                />
              ))}
              <th
                scope="col"
                className="min-w-[5.5rem] border-b border-border px-3 py-2 text-right text-xs font-medium text-muted-foreground"
              >
                操作
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td
                  colSpan={2 + SKILL_APPS.length}
                  className="px-4 py-8 text-center text-xs text-muted-foreground"
                >
                  未发现匹配的本地 Skill 技能目录
                </td>
              </tr>
            ) : (
              rows.map((row) => {
                const hasShared = Boolean(row.byTool["shared"]);
                return (
                  <tr
                    key={row.dirName}
                    className="group transition-colors hover:bg-secondary/35"
                  >
                    <th
                      scope="row"
                      className="sticky left-0 z-[1] max-w-[24rem] border-b border-border/60 bg-card px-4 py-2.5 text-left font-normal shadow-[1px_0_0_0_hsl(var(--border)/0.6)] transition-colors group-hover:bg-secondary/35"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">
                          {row.name}
                        </span>
                        {hasShared ? (
                          <span className="rounded border border-border/80 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            .agents 共享
                          </span>
                        ) : null}
                      </div>
                      <div
                        className="mt-1 truncate text-xs text-muted-foreground"
                        title={row.description || row.dirName}
                      >
                        {row.description || row.dirName}
                      </div>
                    </th>

                    {SKILL_APPS.map((a) => {
                      const entry = row.byTool[a.id];
                      const checked = Boolean(entry);
                      const cellBusy = busyKey === `skill:${row.dirName}:${a.id}`;
                      return (
                        <td
                          key={a.id}
                          className="border-b border-border/60 px-2 py-2.5 text-center align-middle"
                        >
                          <Switch
                            checked={checked}
                            disabled={effectiveReadOnly || cellBusy}
                            onCheckedChange={(v) => void handleSwitchSkillApp(row, a.id, v)}
                            aria-label={`${row.dirName} → ${a.label}`}
                            title={
                              checked
                                ? `已安装在 ${a.label}（点击移除）`
                                : `点击同步复制到 ${a.label}`
                            }
                          />
                        </td>
                      );
                    })}

                    <td className="border-b border-border/60 px-3 py-2.5 text-right align-middle">
                      <div className="inline-flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => void openSkillEditor(row.sample)}
                          title="编辑 SKILL.md"
                          aria-label={`编辑 ${row.name}`}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                        >
                          <IconEdit size={13} />
                        </button>
                        {!effectiveReadOnly ? (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteSkill(row.sample)}
                            title="删除主副本"
                            aria-label={`删除 ${row.name}`}
                            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-destructive/80 transition-colors hover:bg-destructive/15 hover:text-destructive"
                          >
                            <IconTrash size={13} />
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    );
  };

  const editorToolCap = mcpEditor ? toolCaps.find((c) => c.id === mcpEditor.tool) : null;

  return (
    <div className="flex flex-col gap-4 pb-6">
      <section className="overflow-hidden rounded-lg border border-border/75 bg-card/85 shadow-card">
        {/* Hub Card Header (exact legacy header pattern) */}
        <div className="flex flex-col gap-3 border-b border-border/60 px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <div className="flex items-center gap-2.5">
              <h1 className="text-base font-semibold tracking-tight text-foreground">
                {tab === "mcp" ? "MCP 服务器" : "Skills 技能"}
              </h1>
              {/* Compact inline switcher for WebShell / quick switch */}
              <div className="inline-flex rounded-md border border-border/70 bg-secondary/50 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setTab("mcp")}
                  className={`rounded px-2 py-0.5 transition-colors ${
                    tab === "mcp"
                      ? "bg-background font-medium text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  MCP
                </button>
                <button
                  type="button"
                  onClick={() => setTab("skills")}
                  className={`rounded px-2 py-0.5 transition-colors ${
                    tab === "skills"
                      ? "bg-background font-medium text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  Skills
                </button>
              </div>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {tab === "mcp"
                ? "跨 9 个 AI 编程工具统一开关、编辑与探测 MCP 服务器；修改前自动备份并保格式原子写入"
                : "跨 .agents 共享库与各工具目录统一管理、编辑与分发 SKILL.md，并自动发现插件与斜杠命令"}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={loading}
              onClick={() => load()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 bg-card px-3 text-xs text-foreground transition-colors hover:bg-secondary disabled:opacity-45"
            >
              <IconRefresh size={13} className={loading ? "icon-spin text-primary" : ""} />
              <span>刷新</span>
            </button>
            {!effectiveReadOnly && tab === "skills" ? (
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
                className="inline-flex h-8 items-center gap-1 rounded-md border border-border/80 bg-card px-3 text-xs text-foreground transition-colors hover:bg-secondary"
              >
                <span>从目录导入</span>
              </button>
            ) : null}
            {!effectiveReadOnly ? (
              <button
                type="button"
                onClick={() => {
                  if (tab === "mcp") {
                    openNewMcp(mcpScope === "project" ? "project" : "global");
                  } else {
                    setSkillEditor({
                      isNew: true,
                      tool: "shared",
                      dirName: "",
                      readOnly: false,
                      content:
                        "---\nname: my-skill\ndescription: Brief description\n---\n\n# Instructions\n",
                    });
                  }
                }}
                className="inline-flex h-8 items-center gap-1 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
              >
                <IconPlus size={13} />
                <span>{tab === "mcp" ? "新增 MCP" : "新建 Skill"}</span>
              </button>
            ) : null}
          </div>
        </div>

        <div className="flex flex-col gap-4 p-4">
          {/* Device bar + Search + HubScopeTabs */}
          <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-2.5">
              {remotePeers.length > 0 ? (
                <select
                  aria-label="切换设备"
                  value={activePeer}
                  onChange={(e) => setActivePeer(e.target.value)}
                  className="h-8 rounded-md border border-border/80 bg-background px-2.5 text-xs text-foreground outline-none focus:border-primary"
                >
                  <option value="">本机</option>
                  {remotePeers.map((dev) => (
                    <option key={dev} value={dev}>
                      {dev}（远端只读）
                    </option>
                  ))}
                </select>
              ) : null}

              <div className="relative w-full sm:w-64">
                <IconSearch
                  size={13}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={
                    tab === "mcp" ? "搜索 MCP 名称、命令或项目..." : "搜索 Skill 名称、描述或目录..."
                  }
                  className="h-8 w-full rounded-md border border-border/80 bg-background pl-8 pr-7 text-xs text-foreground outline-none focus:border-primary"
                />
                {search ? (
                  <button
                    type="button"
                    aria-label="清除搜索"
                    onClick={() => setSearch("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <IconClose size={12} />
                  </button>
                ) : null}
              </div>

              {tab === "mcp" ? (
                <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-secondary/50 p-0.5 text-xs">
                  {(
                    [
                      ["all", "全部", globalMcpRows.length + totalProjectMcp],
                      ["global", "全局", globalMcpRows.length],
                      ["project", "项目级", totalProjectMcp],
                    ] as const
                  ).map(([val, lbl, cnt]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setMcpScope(val)}
                      className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 transition-colors ${
                        mcpScope === val
                          ? "bg-background font-medium text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <span>{lbl}</span>
                      <span className="num rounded bg-secondary/80 px-1 text-[10px]">{cnt}</span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-secondary/50 p-0.5 text-xs">
                  {(
                    [
                      ["all", "全部", globalSkillRows.length + pluginSkills.length],
                      ["global", "全局技能", globalSkillRows.length],
                      ["plugin", "插件 / 命令", pluginSkills.length],
                    ] as const
                  ).map(([val, lbl, cnt]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setSkillScope(val)}
                      className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 transition-colors ${
                        skillScope === val
                          ? "bg-background font-medium text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <span>{lbl}</span>
                      <span className="num rounded bg-secondary/80 px-1 text-[10px]">{cnt}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <span className="t-caption">
              {tab === "mcp"
                ? "切换开关直接原子写入对应工具配置，密钥永不回显明文"
                : "切换开关即刻复制同步到对应工具目录"}
            </span>
          </div>

          {notice ? (
            <div
              className={`flex items-center justify-between rounded-md border px-3.5 py-2 text-xs ${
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
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive">
              {error}
            </div>
          ) : null}

          {loading && !data ? (
            <div className="space-y-3">
              <div className="skeleton h-40 w-full" />
              <div className="skeleton h-28 w-full" />
            </div>
          ) : tab === "mcp" ? (
            <div className="flex flex-col gap-4">
              {/* HubGlobalSection: Global MCP */}
              {mcpScope === "all" || mcpScope === "global" ? (
                <div className="flex flex-col overflow-hidden rounded-lg border border-border bg-card">
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-secondary/35 px-4 py-2.5">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-foreground">全局 MCP 配置</span>
                      <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        Global
                      </span>
                      <span className="num rounded bg-secondary px-1.5 py-0.5 t-caption font-medium">
                        {globalMcpRows.length}
                      </span>
                    </div>
                    {!effectiveReadOnly ? (
                      <button
                        type="button"
                        onClick={() => openNewMcp("global")}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground hover:bg-secondary"
                      >
                        <IconPlus size={12} />
                        <span>添加全局</span>
                      </button>
                    ) : null}
                  </div>
                  {renderMcpMatrix(globalMcpRows, "暂无全局 MCP 服务器配置")}
                </div>
              ) : null}

              {/* HubProjectSection: Project-scoped MCP */}
              {mcpScope === "all" || mcpScope === "project" ? (
                <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-secondary/20 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                    <div className="flex items-center gap-2">
                      <IconFolder size={15} className="text-muted-foreground" />
                      <span className="text-sm font-medium text-foreground">项目级 MCP 配置</span>
                      <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                        Project
                      </span>
                      <span className="num text-xs text-muted-foreground">
                        {projectMcpGroups.length} 个项目 · {totalProjectMcp} 项
                      </span>
                    </div>
                    {!effectiveReadOnly ? (
                      <button
                        type="button"
                        onClick={() => openNewMcp("project")}
                        className="inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-card px-2.5 text-xs text-foreground hover:bg-secondary"
                      >
                        <IconPlus size={12} />
                        <span>添加项目级</span>
                      </button>
                    ) : null}
                  </div>

                  {projectMcpGroups.length === 0 ? (
                    <div className="rounded-md border border-dashed border-border bg-card/60 px-4 py-6 text-center text-xs text-muted-foreground">
                      暂无项目级 MCP 配置（已扫描授权工作区下的 .mcp.json 等配置文件）
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2.5">
                      {projectMcpGroups.map((group) => {
                        const isOpen = q.length > 0 || expandedProjects.has(group.projectPath);
                        return (
                          <div
                            key={group.projectPath}
                            className="overflow-hidden rounded-md border border-border bg-card"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 bg-secondary/30 px-3.5 py-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedProjects((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(group.projectPath)) next.delete(group.projectPath);
                                    else next.add(group.projectPath);
                                    return next;
                                  })
                                }
                                className="flex min-w-0 flex-1 items-center gap-2 text-left hover:opacity-85"
                              >
                                {isOpen ? (
                                  <IconChevronDown size={14} className="shrink-0 text-muted-foreground" />
                                ) : (
                                  <IconChevronRight size={14} className="shrink-0 text-muted-foreground" />
                                )}
                                <IconFolder size={14} className="shrink-0 text-primary/80" />
                                <span className="truncate text-sm font-medium text-foreground">
                                  {group.projectName}
                                </span>
                                <span
                                  className="hidden truncate font-mono text-xs text-muted-foreground sm:inline"
                                  title={group.projectPath}
                                >
                                  {group.projectPath}
                                </span>
                                <span className="num shrink-0 rounded bg-secondary px-1.5 py-0.5 t-caption">
                                  {group.items.length}
                                </span>
                              </button>
                              {!effectiveReadOnly ? (
                                <button
                                  type="button"
                                  onClick={() => openNewMcp("project", group.projectPath)}
                                  className="inline-flex h-7 items-center gap-1 rounded px-2 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground"
                                >
                                  <IconPlus size={12} />
                                  <span>添加</span>
                                </button>
                              ) : null}
                            </div>
                            {isOpen ? renderMcpMatrix(group.items, "此项目暂无 MCP 配置") : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {/* HubGlobalSection: Global Skills Matrix */}
              {skillScope === "all" || skillScope === "global" ? (
                <div className="flex flex-col overflow-hidden rounded-lg border border-border bg-card">
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-secondary/35 px-4 py-2.5">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-foreground">全局 Skills 矩阵</span>
                      <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        Global
                      </span>
                      <span className="num rounded bg-secondary px-1.5 py-0.5 t-caption font-medium">
                        {globalSkillRows.length}
                      </span>
                    </div>
                  </div>
                  {renderSkillsMatrix(globalSkillRows)}
                </div>
              ) : null}

              {/* Plugin & Slash Commands Read-only Discovery Section */}
              {skillScope === "plugin" || (skillScope === "all" && pluginSkills.length > 0) ? (
                <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/20 p-3">
                  <div className="flex items-center justify-between px-1">
                    <div>
                      <span className="text-sm font-medium text-foreground">
                        插件与斜杠命令发现（只读）
                      </span>
                      <p className="t-caption mt-0.5">
                        自动发现自 <code className="font-mono">.claude/commands</code>、
                        <code className="font-mono">plugins/*/skills</code> 及系统内置目录（点击可只读查看）
                      </p>
                    </div>
                    <span className="num t-caption">{pluginSkills.length}</span>
                  </div>
                  {pluginSkills.length === 0 ? (
                    <div className="rounded-md border border-dashed border-border bg-card py-10 text-center text-xs text-muted-foreground">
                      未发现匹配的插件或斜杠命令 Skill
                    </div>
                  ) : (
                    <div className="max-h-96 divide-y divide-border/60 overflow-auto rounded-md border border-border bg-card">
                      {pluginSkills.map((sk) => (
                        <button
                          key={`${sk.tool}:${sk.path}`}
                          type="button"
                          onClick={() => void openSkillEditor(sk)}
                          className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-xs transition-colors hover:bg-secondary/35"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <ProviderMark tool={sk.tool} label={sk.toolLabel} size={14} />
                              <span className="truncate text-sm font-medium text-foreground">
                                {sk.name}
                              </span>
                              <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                {sk.toolLabel}
                              </span>
                            </div>
                            {sk.description ? (
                              <p className="mt-0.5 truncate text-muted-foreground">{sk.description}</p>
                            ) : null}
                          </div>
                          <span className="hidden max-w-[240px] shrink-0 truncate font-mono text-[10px] text-muted-foreground sm:inline">
                            {sk.path}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          )}
        </div>
      </section>

      {/* Synced Peer Redacted Manifests (read-only discovery -> Diff preview -> local confirmed draft) */}
      {(peerManifests?.manifests.length ?? 0) > 0 ? (
        <section className="rounded-lg border border-border/75 bg-card/85 p-4 shadow-card">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-medium text-foreground">
                对端同步的脱敏扩展清单（.mcp-skills.json）
              </h2>
              <p className="t-caption mt-0.5">
                不含任何对端密钥明文；点击「对比并导入」可查看 Diff 并在本机补填密钥后保存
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
                        </div>
                        {!effectiveReadOnly ? (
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

      {/* MCP Editor Modal */}
      {mcpEditor ? (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => (!mcpSaving ? setMcpEditor(null) : undefined)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg space-y-3 rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">
                {mcpEditor.isNew ? "新增 MCP 服务器" : `编辑 MCP：${mcpEditor.name}`}
              </h3>
              <button
                type="button"
                onClick={() => setMcpEditor(null)}
                className="text-muted-foreground hover:text-foreground"
              >
                <IconClose size={14} />
              </button>
            </div>

            <div className="grid gap-2.5 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">目标工具</span>
                <select
                  disabled={!mcpEditor.isNew}
                  value={mcpEditor.tool}
                  onChange={(e) => {
                    const nextTool = e.target.value;
                    const cap = toolCaps.find((c) => c.id === nextTool);
                    setMcpEditor((p) => {
                      if (!p) return p;
                      const supported = cap?.mcpTransports ?? ["stdio", "http", "sse"];
                      const nextTransport = supported.includes(p.transport)
                        ? p.transport
                        : supported[0] === "http" || supported[0] === "sse"
                          ? supported[0]
                          : "stdio";
                      return { ...p, tool: nextTool, transport: nextTransport };
                    });
                  }}
                  className="h-8 rounded-md border border-border/80 bg-background px-2 text-xs text-foreground outline-none focus:border-primary disabled:opacity-60"
                >
                  {writableMcpTools.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label} ({c.mcpFormat})
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">服务器名称</span>
                <input
                  type="text"
                  disabled={!mcpEditor.isNew}
                  value={mcpEditor.name}
                  onChange={(e) =>
                    setMcpEditor((p) => (p ? { ...p, name: e.target.value } : p))
                  }
                  placeholder="如 context7"
                  className="h-8 rounded-md border border-border/80 bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary disabled:opacity-60"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">作用域</span>
                <select
                  disabled={!mcpEditor.isNew}
                  value={mcpEditor.scope}
                  onChange={(e) =>
                    setMcpEditor((p) =>
                      p
                        ? { ...p, scope: e.target.value === "project" ? "project" : "global" }
                        : p,
                    )
                  }
                  className="h-8 rounded-md border border-border/80 bg-background px-2 text-xs text-foreground outline-none focus:border-primary disabled:opacity-60"
                >
                  <option value="global">全局配置</option>
                  <option value="project">项目级配置</option>
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">传输协议</span>
                <select
                  value={mcpEditor.transport}
                  onChange={(e) =>
                    setMcpEditor((p) =>
                      p
                        ? {
                            ...p,
                            transport:
                              e.target.value === "http" || e.target.value === "sse"
                                ? e.target.value
                                : "stdio",
                          }
                        : p,
                    )
                  }
                  className="h-8 rounded-md border border-border/80 bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
                >
                  {(editorToolCap?.mcpTransports ?? ["stdio", "http", "sse"]).map((tr) => (
                    <option key={tr} value={tr}>
                      {tr}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {mcpEditor.scope === "project" ? (
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">授权项目路径</span>
                <input
                  type="text"
                  value={mcpEditor.projectPath}
                  onChange={(e) =>
                    setMcpEditor((p) => (p ? { ...p, projectPath: e.target.value } : p))
                  }
                  placeholder="已索引工作区的绝对路径"
                  className="h-8 rounded-md border border-border/80 bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary"
                />
              </label>
            ) : null}

            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground">
                {mcpEditor.transport === "stdio" ? "启动命令 (command)" : "服务端 URL"}
              </span>
              <input
                type="text"
                value={mcpEditor.target}
                onChange={(e) =>
                  setMcpEditor((p) => (p ? { ...p, target: e.target.value } : p))
                }
                placeholder={mcpEditor.transport === "stdio" ? "npx" : "https://example.com/mcp"}
                className="h-8 rounded-md border border-border/80 bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary"
              />
            </label>

            {mcpEditor.transport === "stdio" ? (
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">命令行参数（空格分隔）</span>
                <input
                  type="text"
                  value={mcpEditor.argsText}
                  onChange={(e) =>
                    setMcpEditor((p) => (p ? { ...p, argsText: e.target.value } : p))
                  }
                  placeholder="-y @modelcontextprotocol/server-filesystem"
                  className="h-8 rounded-md border border-border/80 bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary"
                />
              </label>
            ) : null}

            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground">
                {mcpEditor.transport === "stdio"
                  ? "新增/覆盖环境变量（KEY=VALUE，每行一条；留空保留已存密钥）"
                  : "新增/覆盖请求头（Header=Value，每行一条；留空保留已存密钥）"}
              </span>
              <textarea
                rows={3}
                value={mcpEditor.kvLines}
                onChange={(e) =>
                  setMcpEditor((p) => (p ? { ...p, kvLines: e.target.value } : p))
                }
                placeholder="API_KEY=..."
                className="rounded-md border border-border/80 bg-background p-2 font-mono text-xs text-foreground outline-none focus:border-primary"
              />
            </label>

            <div className="flex items-center justify-between pt-2">
              <div className="flex items-center gap-2">
                <Switch
                  checked={!mcpEditor.disabled}
                  onCheckedChange={(on) =>
                    setMcpEditor((p) => (p ? { ...p, disabled: !on } : p))
                  }
                />
                <span className="text-muted-foreground">
                  {mcpEditor.disabled ? "保存为已停用" : "保存并启用"}
                </span>
              </div>
              <div className="flex gap-2">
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
                  disabled={
                    mcpSaving ||
                    !mcpEditor.name.trim() ||
                    !mcpEditor.target.trim() ||
                    (mcpEditor.scope === "project" && !mcpEditor.projectPath.trim())
                  }
                  onClick={() => void handleSaveMcp()}
                  className="h-8 rounded-md bg-primary px-3 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
                >
                  {mcpSaving ? "保存中..." : "备份并保存"}
                </button>
              </div>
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
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <h3 className="text-sm font-semibold text-foreground">确认删除 MCP 服务器？</h3>
            <p className="mt-2 text-muted-foreground">
              将从已配置的 {Object.keys(confirmDeleteMcp.byTool).length} 个工具中移除{" "}
              <span className="font-mono font-medium text-foreground">{confirmDeleteMcp.name}</span>
              （写入前自动备份原配置文件）。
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
                onClick={() => void handleDeleteMcpRow()}
                className="h-8 rounded-md bg-destructive px-3 font-medium text-destructive-foreground hover:opacity-90"
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Skill Editor Modal */}
      {skillEditor ? (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => (!skillSaving ? setSkillEditor(null) : undefined)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex w-full max-w-2xl flex-col gap-3 rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">
                {skillEditor.isNew
                  ? "新建 Skill"
                  : skillEditor.readOnly
                    ? `查看 Skill：${skillEditor.dirName}`
                    : `编辑 Skill：${skillEditor.dirName}`}
              </h3>
              <button
                type="button"
                onClick={() => setSkillEditor(null)}
                className="text-muted-foreground hover:text-foreground"
              >
                <IconClose size={14} />
              </button>
            </div>
            {skillEditor.isNew ? (
              <div className="grid gap-2.5 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="text-muted-foreground">存放位置</span>
                  <select
                    value={skillEditor.tool}
                    onChange={(e) =>
                      setSkillEditor((p) => (p ? { ...p, tool: e.target.value } : p))
                    }
                    className="h-8 rounded-md border border-border/80 bg-background px-2 text-xs text-foreground outline-none focus:border-primary"
                  >
                    {SKILL_APPS.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-muted-foreground">目录名 (dirName)</span>
                  <input
                    type="text"
                    value={skillEditor.dirName}
                    onChange={(e) =>
                      setSkillEditor((p) => (p ? { ...p, dirName: e.target.value } : p))
                    }
                    placeholder="my-skill"
                    className="h-8 rounded-md border border-border/80 bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary"
                  />
                </label>
              </div>
            ) : null}
            <textarea
              rows={15}
              readOnly={skillEditor.readOnly}
              value={skillEditor.content}
              onChange={(e) =>
                setSkillEditor((p) => (p ? { ...p, content: e.target.value } : p))
              }
              className="rounded-md border border-border/80 bg-background p-3 font-mono text-xs leading-relaxed text-foreground outline-none focus:border-primary"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setSkillEditor(null)}
                className="h-8 rounded-md border border-border px-3 text-foreground hover:bg-secondary"
              >
                {skillEditor.readOnly ? "关闭" : "取消"}
              </button>
              {!skillEditor.readOnly ? (
                <button
                  type="button"
                  disabled={skillSaving || !skillEditor.dirName.trim()}
                  onClick={() => void handleSaveSkill()}
                  className="h-8 rounded-md bg-primary px-3 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-45"
                >
                  {skillSaving ? "保存中..." : "保存 SKILL.md"}
                </button>
              ) : null}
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
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md space-y-3 rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <h3 className="text-sm font-semibold text-foreground">从本地目录导入 Skill</h3>
            <p className="text-muted-foreground">
              输入包含 <code className="font-mono">SKILL.md</code> 的本地目录绝对路径，将安全复制到目标技能库。
            </p>
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground">源目录绝对路径</span>
              <input
                type="text"
                value={importSkillModal.sourcePath}
                onChange={(e) =>
                  setImportSkillModal((p) => (p ? { ...p, sourcePath: e.target.value } : p))
                }
                placeholder="如 D:\skills\my-skill"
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
                  {SKILL_APPS.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-muted-foreground">自定义目录名（可选）</span>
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
            <div className="flex items-center gap-2 pt-1">
              <Switch
                checked={importSkillModal.overwrite}
                onCheckedChange={(v) =>
                  setImportSkillModal((p) => (p ? { ...p, overwrite: v } : p))
                }
              />
              <span className="text-muted-foreground">若目标已存在则备份并覆盖</span>
            </div>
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
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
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
              <div className="rounded-md border border-primary/40 bg-primary/[0.08] p-3">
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
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-lg border border-border bg-card p-5 text-xs shadow-panel"
          >
            <h3 className="text-sm font-semibold text-foreground">确认移除 Skill？</h3>
            <p className="mt-2 text-muted-foreground">
              将从{" "}
              <span className="font-semibold text-foreground">{confirmDeleteSkill.toolLabel}</span>{" "}
              移除{" "}
              <span className="font-mono text-foreground">
                {confirmDeleteSkill.dirName ?? confirmDeleteSkill.name}
              </span>
              （移除前自动备份 SKILL.md）。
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
                onClick={() => void handleDeleteSkill()}
                className="h-8 rounded-md bg-destructive px-3 font-medium text-destructive-foreground hover:opacity-90"
              >
                确认移除
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
