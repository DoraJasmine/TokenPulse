import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ExtensionDeviceOption,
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
  registerHiddenCachePruner,
  saveSkill,
  toggleMcpServer,
  upsertMcpServer,
  WAKE_EVENT,
} from "../lib/api";
import { FilterDropdown, SingleSelect, type FilterOption } from "../components/FilterDropdown";
import { HoverCard } from "../components/HoverCard";
import { ProviderMark } from "../components/ProviderMark";
import { Switch } from "../components/Switch";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconEdit,
  IconFolder,
  IconMonitor,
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
type SkillScopeFilter = "all" | "global" | "project" | "plugin";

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
  device: string;
  deviceLabel: string;
  isLocal: boolean;
  sample: McpServerEntry;
  byTool: Record<string, McpServerEntry>;
}

interface SkillMatrixRow {
  key: string;
  dirName: string;
  name: string;
  description: string | null;
  device: string;
  deviceLabel: string;
  isLocal: boolean;
  sample: SkillEntry;
  byTool: Record<string, SkillEntry>;
}

const BUILTIN_AGENT_SKILL_NAMES = new Set([
  "create-statusline",
  "imagegen",
  "match-settings-to-the-task",
  "openai-docs",
  "review-agent",
  "skill-creator",
  "skill-installer",
  "create-skill",
  "create-grok-skill",
  "grok-skill-creator",
  "ctx-doctor",
  "ctx-stats",
  "ctx-upgrade",
]);

/**
 * Fallback filter for built-in / plugin-bundled agent skills (mirrors backend `skills.rs`)
 * so un-upgraded remote peers also hide diagnostic/system stubs immediately.
 */
function isBuiltinAgentSkill(sk: SkillEntry): boolean {
  if (sk.scope === "project" || sk.tool === "shared") return false;
  const dirKey = (sk.dirName ?? "").trim().toLowerCase();
  const nameKey = (sk.name ?? "").trim().toLowerCase();
  const pathLower = (sk.path ?? "").replace(/\\/g, "/").toLowerCase();
  if (pathLower.includes("/.agents/skills/") || pathLower.includes("/.cc-switch/skills/")) {
    return false;
  }
  if (BUILTIN_AGENT_SKILL_NAMES.has(dirKey) || BUILTIN_AGENT_SKILL_NAMES.has(nameKey)) {
    return true;
  }
  if (pathLower.includes("/.system/")) {
    return true;
  }
  const descLower = (sk.description ?? "").trim().toLowerCase();
  return (
    descLower.startsWith("interactively create a new grok skill") ||
    descLower.startsWith("create or update a codex skill") ||
    descLower.startsWith("install codex skills into $codex_home/skills")
  );
}

// Module-level store so switching back to MCP/Skills renders instantaneously without spinners.
const extensionsPageStore: {
  availableDevices: ExtensionDeviceOption[];
  peerManifests: SavedPeerManifests | null;
  devicesKey: string | null;
  data: ExtensionsInventory | null;
} = {
  availableDevices: [
    { id: "local", label: "本机", source: "local", device: "local", readOnly: false },
  ],
  peerManifests: null,
  devicesKey: null,
  data: null,
};
let extensionsPageMounted = 0;

registerHiddenCachePruner(() => extensionsPageMounted > 0, () => {
  extensionsPageStore.availableDevices = extensionsPageStore.availableDevices.filter((d) => d.id === "local");
  extensionsPageStore.devicesKey = null;
  extensionsPageStore.data = null;
  extensionsPageStore.peerManifests = null;
});

function isPluginOrCommandSkill(sk: SkillEntry): boolean {
  if (sk.kind === "plugin" || sk.kind === "command" || sk.kind === "nested") return true;
  if (sk.scope === "plugin") return true;
  if (sk.kind === "skill") return false;
  return (
    sk.toolLabel === "Claude Command" ||
    sk.toolLabel.includes("Command") ||
    sk.toolLabel.includes("Plugin") ||
    (sk.dirName ?? "").startsWith("cmd:")
  );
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

function stripVerbatimPrefix(p: string): string {
  if (p.startsWith("\\\\?\\UNC\\")) return `\\\\${p.slice(8)}`;
  if (p.startsWith("\\\\?\\")) return p.slice(4);
  return p;
}

function projectBaseName(p: string): string {
  const cleaned = stripVerbatimPrefix(p).replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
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
  const [expandedSkillProjects, setExpandedSkillProjects] = useState<Set<string>>(() => new Set());
  const [expandedSkillGroups, setExpandedSkillGroups] = useState<Set<string>>(() => new Set());
  const [selectedDevices, setSelectedDevices] = useState<string[]>([]);
  const [availableDevices, setAvailableDevices] = useState<ExtensionDeviceOption[]>(
    () => extensionsPageStore.availableDevices,
  );
  const [deviceWarnings, setDeviceWarnings] = useState<string[]>([]);
  const [data, setData] = useState<ExtensionsInventory | null>(() =>
    extensionsPageStore.devicesKey === "" ? extensionsPageStore.data : null,
  );
  const [peerManifests, setPeerManifests] = useState<SavedPeerManifests | null>(
    () => extensionsPageStore.peerManifests,
  );
  const [loading, setLoading] = useState(() => extensionsPageStore.data === null);
  const [syncingPeers, setSyncingPeers] = useState(0);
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

  const includesLocal =
    selectedDevices.length === 0 || selectedDevices.includes("local");
  const effectiveReadOnly = readOnly || !includesLocal ||
    !availableDevices.some((d) => d.id === "local" && !d.readOnly);
  const loadRef = useRef<AbortController | null>(null);
  const activeKeyRef = useRef<string | null>(null);
  const skillSeq = useRef(0);
  const devicesKey = selectedDevices.join(",");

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

  const load = (forceRefresh = false) => {
    if (activeKeyRef.current !== devicesKey) return;
    loadRef.current?.abort();
    const controller = new AbortController();
    loadRef.current = controller;
    const { signal } = controller;
    const activeKey = devicesKey;
    const hasWarm =
      !forceRefresh &&
      extensionsPageStore.data !== null &&
      extensionsPageStore.devicesKey === activeKey;
    if (!hasWarm) {
      setLoading(true);
    }
    setError(null);
    setDeviceWarnings([]);

    Promise.all([
      fetchJson<{ devices?: ExtensionDeviceOption[] }>("/api/extensions/devices", { signal }).catch(() => null),
      fetchJson<{ peers?: { device: string; enabled?: boolean; visible?: boolean }[] }>("/api/remote-node", { signal }).catch(
        () => null,
      ),
      fetchJson<SavedPeerManifests>("/api/sync/manifests", { signal }).catch(() => null),
    ])
      .then(([devRes, remoteRes, manifestRes]) => {
        if (signal.aborted) return;
        if (manifestRes) {
          extensionsPageStore.peerManifests = manifestRes;
          setPeerManifests(manifestRes);
        }

        let devicesList: ExtensionDeviceOption[] = [];
        if (devRes?.devices && devRes.devices.length > 0) {
          devicesList = devRes.devices;
        } else {
          devicesList = [
            { id: "local", label: "本机", source: "local", device: "local", readOnly: false },
          ];
          const seen = new Set<string>(["local"]);
          for (const p of remoteRes?.peers ?? []) {
            if (p.visible === false) seen.add(p.device.trim().toLowerCase());
          }
          for (const p of remoteRes?.peers ?? []) {
            if (p.enabled === false || p.visible === false) continue;
            const name = p.device?.trim();
            if (name && !seen.has(name.toLowerCase())) {
              seen.add(name.toLowerCase());
              devicesList.push({
                id: `peer:${name}`,
                label: name,
                source: "remote-node",
                device: name,
                readOnly: true,
              });
            }
          }
          for (const mf of manifestRes?.manifests ?? []) {
            const name = mf.device?.trim();
            if (name && !seen.has(name.toLowerCase())) {
              seen.add(name.toLowerCase());
              devicesList.push({
                id: `manifest:${name}`,
                label: name,
                source: "manifest",
                device: name,
                readOnly: true,
              });
            }
          }
        }
        extensionsPageStore.availableDevices = devicesList;
        setAvailableDevices(devicesList);

        const missing = selectedDevices.filter((id) => !devicesList.some((d) => d.id === id));
        const effectiveTargets = selectedDevices.length
          ? devicesList.filter((d) => selectedDevices.includes(d.id))
          : devicesList;
        if (!effectiveTargets.length) {
          extensionsPageStore.data = null;
          setData(null);
          throw new Error(`所选设备不可用：${missing.join("、")}。请重新选择设备。`);
        }

        const fetchForDevice = async (
          dev: ExtensionDeviceOption,
        ): Promise<{ dev: ExtensionDeviceOption; inv: ExtensionsInventory }> => {
          if (dev.source === "local") {
            const inv = await fetchExtensions(signal, forceRefresh);
            return { dev, inv };
          }
          if (dev.source === "remote-node") {
            const qs = forceRefresh ? "?refresh=1" : "";
            const inv = await fetchJson<ExtensionsInventory>(
              `/api/remote-node/peer/${encodeURIComponent(dev.device)}/extensions${qs}`,
              { signal },
            );
            return { dev, inv };
          }
          if (dev.source === "wsl") {
            const inv = await fetchJson<ExtensionsInventory>(
              `/api/extensions/wsl/${encodeURIComponent(dev.device)}`,
              { signal },
            );
            return { dev, inv };
          }
          const mf = (manifestRes?.manifests ?? []).find((m) => m.device === dev.device);
          const inv: ExtensionsInventory = {
            mcpServers: (mf?.mcpServers ?? []).map((srv) => ({
              tool: srv.tool,
              toolLabel: srv.toolLabel,
              name: srv.name,
              scope: "global",
              transport: srv.transport,
              target: srv.target,
              args: srv.args ?? [],
              envKeys: srv.envKeys ?? [],
              headerKeys: srv.headerKeys ?? [],
              disabled: srv.disabled,
              writable: false,
              sourceFile: "同步脱敏清单 (.mcp-skills.json)",
            })),
            skills: (mf?.skills ?? []).map((sk) => ({
              tool: sk.tool,
              toolLabel: sk.toolLabel,
              dirName: sk.dirName,
              name: sk.name,
              description: sk.description ?? null,
              kind: "skill",
              readOnly: true,
              path: "同步脱敏清单 (.mcp-skills.json)",
            })),
            tools: [],
            authorizedProjects: [],
          };
          return { dev, inv };
        };

        // Progressive per-device merge so fast/cached devices render immediately.
        const resolvedMap = new Map<string, ExtensionsInventory>();
        const failedLabels = [...missing];
        let remaining = effectiveTargets.length;
        setSyncingPeers(effectiveTargets.length > 1 ? effectiveTargets.length : 0);

        const flush = (isFinal: boolean) => {
          if (signal.aborted) return;
          const mergedMcp: McpServerEntry[] = [];
          const mergedSkills: SkillEntry[] = [];
          let mergedTools: ToolExtensionCapabilities[] = [];
          const mergedProjects = new Set<string>();

          for (const dev of effectiveTargets) {
            const inv = resolvedMap.get(dev.id);
            if (!inv) continue;
            if (inv.tools && inv.tools.length > 0) {
              if (mergedTools.length === 0) {
                mergedTools = inv.tools.map((t) => ({ ...t }));
              } else {
                const byId = new Map(mergedTools.map((t) => [t.id, t]));
                for (const t of inv.tools) {
                  const prev = byId.get(t.id);
                  if (prev) prev.installed = prev.installed || t.installed;
                  else {
                    mergedTools.push({ ...t });
                    byId.set(t.id, t);
                  }
                }
              }
            }
            for (const p of inv.authorizedProjects ?? []) mergedProjects.add(p);
            for (const srv of inv.mcpServers ?? []) {
              mergedMcp.push({
                ...srv,
                device: dev.id,
                deviceLabel: dev.label,
                writable: dev.source === "local" && !dev.readOnly && srv.writable !== false,
              });
            }
            for (const sk of inv.skills ?? []) {
              if (isBuiltinAgentSkill(sk)) continue;
              mergedSkills.push({
                ...sk,
                device: dev.id,
                deviceLabel: dev.label,
                readOnly: dev.source !== "local" || dev.readOnly || sk.readOnly,
              });
            }
          }

          setDeviceWarnings([...failedLabels]);
          if (resolvedMap.size > 0) {
            const nextInv: ExtensionsInventory = {
              mcpServers: mergedMcp,
              skills: mergedSkills,
              tools: mergedTools,
              authorizedProjects: [...mergedProjects],
            };
            extensionsPageStore.devicesKey = activeKey;
            extensionsPageStore.data = nextInv;
            setData(nextInv);
            setLoading(false);
          } else if (isFinal) {
            setError(`读取设备扩展失败：${failedLabels.join("、")}`);
            setData(null);
            setLoading(false);
          }
          setSyncingPeers(isFinal ? 0 : remaining);
        };

        for (const dev of effectiveTargets) {
          fetchForDevice(dev)
            .then(({ inv }) => {
              if (signal.aborted) return;
              resolvedMap.set(dev.id, inv);
              remaining -= 1;
              flush(remaining === 0);
            })
            .catch(() => {
              if (signal.aborted) return;
              failedLabels.push(dev.label);
              remaining -= 1;
              flush(remaining === 0);
            });
        }
      })
      .catch((err: unknown) => {
        if (signal.aborted) return;
        setError(err instanceof Error ? err.message : "扫描扩展失败");
        setLoading(false);
        setSyncingPeers(0);
      });
  };

  useEffect(() => {
    extensionsPageMounted += 1;
    return () => {
      extensionsPageMounted = Math.max(0, extensionsPageMounted - 1);
    };
  }, []);

  useEffect(() => {
    activeKeyRef.current = devicesKey;
    setData(extensionsPageStore.devicesKey === devicesKey ? extensionsPageStore.data : null);
    load();
    return () => {
      activeKeyRef.current = null;
      loadRef.current?.abort();
      skillSeq.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [devicesKey]);

  useEffect(() => {
    const onSse = (event: Event) => {
      const detail = (event as CustomEvent<{ type?: string }>).detail;
      if (detail?.type === "extensions-updated" && includesLocal) {
        load();
      }
    };
    const onWake = (event: Event) => {
      const hiddenMs = (event as CustomEvent<{ hiddenMs?: number }>).detail?.hiddenMs ?? 0;
      if (hiddenMs >= 30_000 && includesLocal) {
        load();
      }
    };
    window.addEventListener("dm:sse", onSse);
    window.addEventListener(WAKE_EVENT, onWake);
    return () => {
      window.removeEventListener("dm:sse", onSse);
      window.removeEventListener(WAKE_EVENT, onWake);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [devicesKey, includesLocal]);

  const deviceOptions = useMemo<FilterOption[]>(
    () =>
      availableDevices.map((d) => ({
        value: d.id,
        label: d.label,
        badge:
          d.source === "local"
            ? undefined
            : d.source === "wsl"
              ? "WSL 只读"
              : d.source === "manifest"
                ? "同步清单"
                : "只读",
        icon: (
          <IconMonitor
            size={12}
            className={d.source === "local" ? "text-muted-foreground" : "text-primary"}
          />
        ),
      })),
    [availableDevices],
  );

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

  // Build deduplicated MCP rows separated into Global vs Project-scoped (partitioned by device)
  const { globalMcpRows, projectMcpGroups, totalProjectMcp } = useMemo(() => {
    const globalMap = new Map<string, McpMatrixRow>();
    const projectMap = new Map<
      string,
      {
        key: string;
        projectPath: string;
        device: string;
        deviceLabel: string;
        isLocal: boolean;
        rows: Map<string, McpMatrixRow>;
      }
    >();

    for (const srv of data?.mcpServers ?? []) {
      const devId = srv.device || "local";
      const devLabel = srv.deviceLabel || "本机";
      const isLocal = devId === "local";
      const isProject = srv.scope === "project" && Boolean(srv.projectPath);
      if (q) {
        const hit =
          srv.name.toLowerCase().includes(q) ||
          srv.target.toLowerCase().includes(q) ||
          srv.toolLabel.toLowerCase().includes(q) ||
          devLabel.toLowerCase().includes(q) ||
          (srv.projectPath ?? "").toLowerCase().includes(q);
        if (!hit) continue;
      }
      if (isProject) {
        const pPath = stripVerbatimPrefix(srv.projectPath!);
        const bucketKey = `${devId}::${pPath}`;
        let bucket = projectMap.get(bucketKey);
        if (!bucket) {
          bucket = {
            key: bucketKey,
            projectPath: pPath,
            device: devId,
            deviceLabel: devLabel,
            isLocal,
            rows: new Map(),
          };
          projectMap.set(bucketKey, bucket);
        }
        const rowId = `${devId}:${srv.name}`;
        let row = bucket.rows.get(rowId);
        if (!row) {
          row = {
            key: `project:${devId}:${pPath}:${srv.name}`,
            name: srv.name,
            scope: "project",
            projectPath: pPath,
            device: devId,
            deviceLabel: devLabel,
            isLocal,
            sample: srv,
            byTool: {},
          };
          bucket.rows.set(rowId, row);
        }
        row.byTool[srv.tool] = srv;
      } else {
        const rowId = `${devId}:${srv.name}`;
        let row = globalMap.get(rowId);
        if (!row) {
          row = {
            key: `global:${devId}:${srv.name}`,
            name: srv.name,
            scope: "global",
            projectPath: "",
            device: devId,
            deviceLabel: devLabel,
            isLocal,
            sample: srv,
            byTool: {},
          };
          globalMap.set(rowId, row);
        }
        row.byTool[srv.tool] = srv;
      }
    }

    const sortRows = (a: McpMatrixRow, b: McpMatrixRow) =>
      a.name.localeCompare(b.name) ||
      Number(b.isLocal) - Number(a.isLocal) ||
      a.deviceLabel.localeCompare(b.deviceLabel);

    const globalRows = [...globalMap.values()].sort(sortRows);
    const groups = [...projectMap.values()]
      .map((entry) => ({
        key: entry.key,
        projectPath: entry.projectPath,
        projectName: projectBaseName(entry.projectPath),
        device: entry.device,
        deviceLabel: entry.deviceLabel,
        isLocal: entry.isLocal,
        items: [...entry.rows.values()].sort(sortRows),
      }))
      .sort(
        (a, b) =>
          Number(b.isLocal) - Number(a.isLocal) ||
          a.projectName.localeCompare(b.projectName) ||
          a.deviceLabel.localeCompare(b.deviceLabel),
      );
    const totalProj = groups.reduce((sum, g) => sum + g.items.length, 0);
    return { globalMcpRows: globalRows, projectMcpGroups: groups, totalProjectMcp: totalProj };
  }, [data, q]);

  // Build deduplicated Skills rows separated into Global Matrix, Project-scoped groups, and Bundled Plugin/Nested/Command groups
  const {
    globalSkillRows,
    projectSkillGroups,
    totalProjectSkills,
    pluginSkillGroups,
    totalPluginSkills,
  } = useMemo(() => {
    const globalMap = new Map<string, SkillMatrixRow>();
    const projectMap = new Map<
      string,
      {
        key: string;
        projectPath: string;
        device: string;
        deviceLabel: string;
        isLocal: boolean;
        rows: Map<string, SkillMatrixRow>;
      }
    >();
    const bundleMap = new Map<
      string,
      {
        key: string;
        groupName: string;
        kind: "plugin" | "nested" | "command";
        device: string;
        deviceLabel: string;
        isLocal: boolean;
        tool: string;
        toolLabel: string;
        items: SkillEntry[];
      }
    >();

    for (const sk of data?.skills ?? []) {
      const devId = sk.device || "local";
      const devLabel = sk.deviceLabel || "本机";
      const isLocal = devId === "local";
      const isProject = sk.scope === "project" && Boolean(sk.projectPath);
      if (q) {
        const hit =
          sk.name.toLowerCase().includes(q) ||
          (sk.dirName ?? "").toLowerCase().includes(q) ||
          (sk.description ?? "").toLowerCase().includes(q) ||
          (sk.groupName ?? "").toLowerCase().includes(q) ||
          (sk.projectPath ?? "").toLowerCase().includes(q) ||
          sk.toolLabel.toLowerCase().includes(q) ||
          devLabel.toLowerCase().includes(q);
        if (!hit) continue;
      }

      if (isProject) {
        const pPath = stripVerbatimPrefix(sk.projectPath!);
        const bucketKey = `${devId}::${pPath}`;
        let bucket = projectMap.get(bucketKey);
        if (!bucket) {
          bucket = {
            key: bucketKey,
            projectPath: pPath,
            device: devId,
            deviceLabel: devLabel,
            isLocal,
            rows: new Map(),
          };
          projectMap.set(bucketKey, bucket);
        }
        const dirKey = sk.dirName ?? sk.name;
        const rowKey = `proj:${devId}:${pPath}:${dirKey}`;
        let row = bucket.rows.get(rowKey);
        if (!row) {
          row = {
            key: rowKey,
            dirName: dirKey,
            name: sk.name,
            description: sk.description ?? null,
            device: devId,
            deviceLabel: devLabel,
            isLocal: false,
            sample: sk,
            byTool: {},
          };
          bucket.rows.set(rowKey, row);
        }
        if (!row.description && sk.description) row.description = sk.description;
        row.byTool[sk.tool] = sk;
        continue;
      }

      if (isPluginOrCommandSkill(sk)) {
        const kind: "plugin" | "nested" | "command" =
          sk.kind === "command"
            ? "command"
            : sk.kind === "nested"
              ? "nested"
              : "plugin";
        const groupName = sk.groupName || sk.toolLabel || "扩展技能";
        const gKey = `${devId}:${kind}:${groupName}`;
        let grp = bundleMap.get(gKey);
        if (!grp) {
          grp = {
            key: gKey,
            groupName,
            kind,
            device: devId,
            deviceLabel: devLabel,
            isLocal,
            tool: sk.tool,
            toolLabel: sk.toolLabel,
            items: [],
          };
          bundleMap.set(gKey, grp);
        }
        grp.items.push(sk);
        continue;
      }

      const dirKey = sk.dirName ?? sk.name;
      const rowKey = `${devId}:${dirKey}`;
      let row = globalMap.get(rowKey);
      if (!row) {
        row = {
          key: rowKey,
          dirName: dirKey,
          name: sk.name,
          description: sk.description ?? null,
          device: devId,
          deviceLabel: devLabel,
          isLocal,
          sample: sk,
          byTool: {},
        };
        globalMap.set(rowKey, row);
      }
      if (!row.description && sk.description) row.description = sk.description;
      row.byTool[sk.tool] = sk;
    }

    const sortSkillRows = (a: SkillMatrixRow, b: SkillMatrixRow) =>
      a.name.localeCompare(b.name) ||
      Number(b.isLocal) - Number(a.isLocal) ||
      a.deviceLabel.localeCompare(b.deviceLabel);

    const projGroups = [...projectMap.values()]
      .map((entry) => ({
        key: entry.key,
        projectPath: entry.projectPath,
        projectName: projectBaseName(entry.projectPath),
        device: entry.device,
        deviceLabel: entry.deviceLabel,
        isLocal: entry.isLocal,
        items: [...entry.rows.values()].sort(sortSkillRows),
      }))
      .sort(
        (a, b) =>
          Number(b.isLocal) - Number(a.isLocal) ||
          a.projectName.localeCompare(b.projectName) ||
          a.deviceLabel.localeCompare(b.deviceLabel),
      );

    const bGroups = [...bundleMap.values()]
      .map((g) => ({
        ...g,
        items: [...g.items].sort((a, b) => a.name.localeCompare(b.name)),
      }))
      .sort(
        (a, b) =>
          b.items.length - a.items.length ||
          a.groupName.localeCompare(b.groupName) ||
          a.deviceLabel.localeCompare(b.deviceLabel),
      );

    return {
      globalSkillRows: [...globalMap.values()].sort(sortSkillRows),
      projectSkillGroups: projGroups,
      totalProjectSkills: projGroups.reduce((s, g) => s + g.items.length, 0),
      pluginSkillGroups: bGroups,
      totalPluginSkills: bGroups.reduce((s, g) => s + g.items.length, 0),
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
    if (effectiveReadOnly || srv.writable === false) return;
    setMcpEditor({
      isNew: false,
      tool: srv.tool,
      name: srv.name,
      scope: srv.scope === "project" ? "project" : "global",
      projectPath: srv.projectPath ?? "",
      transport:
        srv.transport === "http" || srv.transport === "sse" ? srv.transport : "stdio",
      target: srv.target,
      argsText: srv.args.join("\n"),
      preservedEnvKeys: [...srv.envKeys],
      preservedHeaderKeys: [...(srv.headerKeys ?? [])],
      kvLines: "",
      disabled: srv.disabled,
    });
  };

  const handleSaveMcp = async () => {
    if (!mcpEditor || mcpSaving) return;
    setMcpEditor({ ...mcpEditor, kvLines: "" });
    if (effectiveReadOnly) return;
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
        args: isStdio && mcpEditor.argsText ? mcpEditor.argsText.split(/\r?\n/) : [],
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
    if (effectiveReadOnly || !row.isLocal || row.sample.writable === false ||
        row.byTool[toolCap.id]?.writable === false || !toolCap.mcpWritable) return;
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
    if (!confirmDeleteMcp || effectiveReadOnly || !confirmDeleteMcp.isLocal) return;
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
    if (effectiveReadOnly || !row.isLocal || row.sample.readOnly || row.byTool[targetToolId]?.readOnly) return;
    const existing = row.byTool[targetToolId];
    if (!nextChecked) {
      if (existing && !existing.readOnly) {
        setConfirmDeleteSkill(existing);
      }
      return;
    }
    const cellKey = `skill:${row.key}:${targetToolId}`;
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
    const seq = ++skillSeq.current;
    const dirName = sk.dirName ?? sk.name;
    const isRemote = Boolean(sk.device && sk.device !== "local");
    setNotice(null);
    if (isRemote) {
      setSkillEditor({
        isNew: false,
        tool: sk.tool,
        dirName,
        readOnly: true,
        content: `# ${sk.name}\n\n设备：${sk.deviceLabel || sk.device}\n路径：${sk.path || "（远端只读）"}\n\n${sk.description || "（远端只读视图仅展示摘要元数据）"}`,
      });
      return;
    }
    try {
      const detail: SkillDetail = await fetchSkillContent(sk.tool, dirName);
      if (seq !== skillSeq.current) return;
      setSkillEditor({
        isNew: false,
        tool: detail.tool,
        dirName: detail.dirName,
        readOnly: Boolean(sk.readOnly || detail.readOnly || effectiveReadOnly),
        content: detail.content,
      });
    } catch (err: unknown) {
      if (seq !== skillSeq.current) return;
      setNotice({
        kind: "error",
        text: `读取 SKILL.md 失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    }
  };

  const handleSaveSkill = async () => {
    if (effectiveReadOnly || !skillEditor || skillSaving || skillEditor.readOnly) return;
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
    if (!confirmDeleteSkill || effectiveReadOnly || confirmDeleteSkill.readOnly) return;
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
    if (effectiveReadOnly || !importSkillModal || !importSkillModal.sourcePath.trim()) return;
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
                const rowReadOnly = effectiveReadOnly || !row.isLocal || row.sample.writable === false;
                const enabledToolLabels = writableMcpTools
                  .filter((c) => row.byTool[c.id] && !row.byTool[c.id].disabled)
                  .map((c) => c.label);
                const envKeys = [...new Set(Object.values(row.byTool).flatMap((e) => e.envKeys ?? []))];
                const headerKeys = [
                  ...new Set(Object.values(row.byTool).flatMap((e) => e.headerKeys ?? [])),
                ];

                const mcpHoverContent = (
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} />
                        <span className="break-words text-xs font-semibold text-foreground">
                          {row.name}
                        </span>
                      </div>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          row.isLocal
                            ? "bg-secondary text-muted-foreground"
                            : "bg-primary/15 text-primary"
                        }`}
                      >
                        {row.deviceLabel}
                      </span>
                    </div>
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-[11px]">
                      <dt className="text-muted-foreground">作用域</dt>
                      <dd className="text-foreground">
                        {row.scope === "project" ? "项目级" : "全局"}
                        {rowReadOnly ? "（只读）" : ""}
                      </dd>
                      {row.projectPath || row.sample.sourceFile ? (
                        <>
                          <dt className="text-muted-foreground">
                            {row.projectPath ? "项目路径" : "配置文件"}
                          </dt>
                          <dd className="break-all font-mono text-[10px] text-foreground">
                            {row.projectPath || row.sample.sourceFile}
                          </dd>
                        </>
                      ) : null}
                      <dt className="text-muted-foreground">传输方式</dt>
                      <dd className="font-mono uppercase text-foreground">
                        {row.sample.transport}
                      </dd>
                      {summaryLine ? (
                        <>
                          <dt className="text-muted-foreground">命令 / 端点</dt>
                          <dd className="break-all font-mono text-[10px] text-foreground">
                            {summaryLine}
                          </dd>
                        </>
                      ) : null}
                      {envKeys.length > 0 ? (
                        <>
                          <dt className="text-muted-foreground">环境变量键</dt>
                          <dd className="break-all font-mono text-[10px] text-foreground">
                            {envKeys.join(", ")}
                          </dd>
                        </>
                      ) : null}
                      {headerKeys.length > 0 ? (
                        <>
                          <dt className="text-muted-foreground">请求头键</dt>
                          <dd className="break-all font-mono text-[10px] text-foreground">
                            {headerKeys.join(", ")}
                          </dd>
                        </>
                      ) : null}
                      {health ? (
                        <>
                          <dt className="text-muted-foreground">连通探测</dt>
                          <dd className={health.ok ? "text-success" : "text-destructive"}>
                            {health.ok
                              ? `正常 (${health.latencyMs}ms${health.toolCount != null ? ` · ${health.toolCount} tools` : ""})`
                              : health.detail || "不可达"}
                          </dd>
                        </>
                      ) : null}
                      <dt className="text-muted-foreground">已启用工具</dt>
                      <dd className="text-foreground">
                        {enabledToolLabels.length > 0 ? enabledToolLabels.join(" · ") : "未启用"}
                      </dd>
                    </dl>
                  </div>
                );

                return (
                  <tr
                    key={row.key}
                    className="group transition-colors hover:bg-secondary/35"
                  >
                    <th
                      scope="row"
                      className="sticky left-0 z-[1] max-w-[24rem] border-b border-border/60 bg-card px-4 py-2.5 text-left font-normal shadow-[1px_0_0_0_hsl(var(--border)/0.6)] transition-colors group-hover:bg-secondary/35"
                    >
                      <HoverCard
                        widthClassName="w-[380px] max-w-[92vw]"
                        content={mcpHoverContent}
                        trigger={
                          <div className="cursor-default">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} />
                              <span className="truncate text-sm font-medium text-foreground">
                                {row.name}
                              </span>
                              {availableDevices.length > 1 || selectedDevices.length > 0 ? (
                                <span
                                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                    row.isLocal
                                      ? "bg-secondary/80 text-muted-foreground"
                                      : "bg-primary/15 text-primary"
                                  }`}
                                >
                                  {row.deviceLabel}
                                </span>
                              ) : null}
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
                            <div className="mt-1 truncate pl-4 font-mono text-[11px] text-muted-foreground">
                              {summaryLine}
                            </div>
                          </div>
                        }
                      />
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
                              rowReadOnly || entry?.writable === false ||
                              cellBusy ||
                              !supports ||
                              (!entry && row.scope !== "project" && !c.installed)
                            }
                            onCheckedChange={(v) => void handleSwitchMcpApp(row, c, v)}
                            aria-label={`${row.name} → ${c.label}`}
                            title={
                              rowReadOnly
                                ? "只读"
                                : !supports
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
                        {row.isLocal ? (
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
                        {!rowReadOnly ? (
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
                const rowReadOnly = effectiveReadOnly || !row.isLocal || row.sample.readOnly;
                const enabledSkillTools = SKILL_APPS.filter((a) => Boolean(row.byTool[a.id])).map(
                  (a) => a.label,
                );
                const skillHoverContent = (
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <span className="break-words text-xs font-semibold text-foreground">
                        {row.name}
                      </span>
                      <span
                        className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          row.isLocal
                            ? "bg-secondary text-muted-foreground"
                            : "bg-primary/15 text-primary"
                        }`}
                      >
                        {row.deviceLabel}
                      </span>
                    </div>
                    {row.description ? (
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        {row.description}
                      </p>
                    ) : null}
                    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-[11px]">
                      <dt className="text-muted-foreground">目录名</dt>
                      <dd className="break-all font-mono text-[10px] text-foreground">
                        {row.dirName}
                      </dd>
                      {row.sample.path ? (
                        <>
                          <dt className="text-muted-foreground">路径</dt>
                          <dd className="break-all font-mono text-[10px] text-foreground">
                            {row.sample.path}
                          </dd>
                        </>
                      ) : null}
                      <dt className="text-muted-foreground">已启用工具</dt>
                      <dd className="text-foreground">
                        {enabledSkillTools.length > 0 ? enabledSkillTools.join(" · ") : "无"}
                      </dd>
                      <dt className="text-muted-foreground">权限</dt>
                      <dd className="text-foreground">
                        {rowReadOnly ? "只读" : "可读写与分发"}
                      </dd>
                    </dl>
                  </div>
                );
                return (
                  <tr
                    key={row.key}
                    className="group transition-colors hover:bg-secondary/35"
                  >
                    <th
                      scope="row"
                      className="sticky left-0 z-[1] max-w-[24rem] border-b border-border/60 bg-card px-4 py-2.5 text-left font-normal shadow-[1px_0_0_0_hsl(var(--border)/0.6)] transition-colors group-hover:bg-secondary/35"
                    >
                      <HoverCard
                        widthClassName="w-[380px] max-w-[92vw]"
                        content={skillHoverContent}
                        trigger={
                          <div className="cursor-default">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="truncate text-sm font-medium text-foreground">
                                {row.name}
                              </span>
                              {availableDevices.length > 1 ? (
                                <span
                                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                    row.isLocal
                                      ? "bg-secondary/80 text-muted-foreground"
                                      : "bg-primary/15 text-primary"
                                  }`}
                                >
                                  {row.deviceLabel}
                                </span>
                              ) : null}
                              {hasShared ? (
                                <span className="rounded border border-border/80 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                  .agents 共享
                                </span>
                              ) : null}
                            </div>
                            <div className="mt-1 truncate text-xs text-muted-foreground">
                              {row.description || row.dirName}
                            </div>
                          </div>
                        }
                      />
                    </th>

                    {SKILL_APPS.map((a) => {
                      const entry = row.byTool[a.id];
                      const checked = Boolean(entry);
                      const cellBusy = busyKey === `skill:${row.key}:${a.id}`;
                      return (
                        <td
                          key={a.id}
                          className="border-b border-border/60 px-2 py-2.5 text-center align-middle"
                        >
                          <Switch
                            checked={checked}
                            disabled={rowReadOnly || entry?.readOnly || cellBusy}
                            onCheckedChange={(v) => void handleSwitchSkillApp(row, a.id, v)}
                            aria-label={`${row.dirName} → ${a.label}`}
                            title={
                              rowReadOnly
                                ? "只读"
                                : checked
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
                          title={rowReadOnly ? "只读查看 Skill 摘要" : "编辑 SKILL.md"}
                          aria-label={`编辑 ${row.name}`}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                        >
                          <IconEdit size={13} />
                        </button>
                        {!rowReadOnly ? (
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
      <section className="tp-well overflow-hidden">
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
            {syncingPeers > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-secondary/50 px-2 py-0.5 text-[11px] text-muted-foreground">
                <IconRefresh size={11} className="icon-spin text-primary" />
                <span>同步远端中…</span>
              </span>
            ) : null}
            <button
              type="button"
              disabled={loading || syncingPeers > 0}
              onClick={() => load(true)}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 bg-card px-3 text-xs text-foreground transition-colors hover:bg-secondary disabled:opacity-45"
            >
              <IconRefresh size={13} className={loading || syncingPeers > 0 ? "icon-spin text-primary" : ""} />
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
                    skillSeq.current++;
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
              {availableDevices.length > 1 ? (
                <FilterDropdown
                  ariaLabel="切换设备"
                  allLabel="全部设备"
                  options={deviceOptions}
                  value={selectedDevices}
                  onChange={setSelectedDevices}
                  triggerIcon={<IconMonitor size={12} className="text-muted-foreground" />}
                  triggerClassName="min-w-[132px] max-w-[200px]"
                />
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
                      ["all", "全部", globalSkillRows.length + totalProjectSkills + totalPluginSkills],
                      ["global", "全局", globalSkillRows.length],
                      ["project", "项目级", totalProjectSkills],
                      ["plugin", "插件 / 技能包", totalPluginSkills],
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

          {deviceWarnings.length > 0 ? (
            <div className="rounded-md border border-warning/40 bg-warning/10 px-3.5 py-2 text-xs text-warning">
              部分设备扩展暂不可达（已显示其余设备）：{deviceWarnings.join("、")}
            </div>
          ) : null}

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
                        const isOpen = q.length > 0 || expandedProjects.has(group.key);
                        return (
                          <div
                            key={group.key}
                            className="overflow-hidden rounded-md border border-border bg-card"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 bg-secondary/30 px-3.5 py-2">
                              <button
                                type="button"
                                aria-expanded={isOpen}
                                onClick={() =>
                                  setExpandedProjects((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(group.key)) next.delete(group.key);
                                    else next.add(group.key);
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
                                {availableDevices.length > 1 ? (
                                  <span
                                    className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                      group.isLocal
                                        ? "bg-secondary/80 text-muted-foreground"
                                        : "bg-primary/15 text-primary"
                                    }`}
                                  >
                                    {group.deviceLabel}
                                  </span>
                                ) : null}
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
                              {!effectiveReadOnly && group.isLocal ? (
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

              {/* Project-scoped Skills Section (mirrors Project-scoped MCP) */}
              {skillScope === "project" ||
              (skillScope === "all" && projectSkillGroups.length > 0) ? (
                <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-secondary/20 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                    <div className="flex items-center gap-2">
                      <IconFolder size={15} className="text-muted-foreground" />
                      <span className="text-sm font-medium text-foreground">项目级 Skills 配置</span>
                      <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                        Project
                      </span>
                      <span className="num text-xs text-muted-foreground">
                        {projectSkillGroups.length} 个项目 · {totalProjectSkills} 项
                      </span>
                    </div>
                  </div>

                  {projectSkillGroups.length === 0 ? (
                    <div className="rounded-md border border-dashed border-border bg-card/60 px-4 py-6 text-center text-xs text-muted-foreground">
                      暂无项目级 Skills（已扫描授权工作区下的 .agents/skills、.claude/skills、.codex/skills 等目录）
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2.5">
                      {projectSkillGroups.map((group) => {
                        const isOpen = q.length > 0 || expandedSkillProjects.has(group.key);
                        return (
                          <div
                            key={group.key}
                            className="overflow-hidden rounded-md border border-border bg-card"
                          >
                            <button
                              type="button"
                              aria-expanded={isOpen}
                              onClick={() =>
                                setExpandedSkillProjects((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(group.key)) next.delete(group.key);
                                  else next.add(group.key);
                                  return next;
                                })
                              }
                              className="flex w-full items-center gap-2 bg-secondary/30 px-3.5 py-2.5 text-left transition-colors hover:bg-secondary/45"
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
                              {availableDevices.length > 1 ? (
                                <span
                                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                    group.isLocal
                                      ? "bg-secondary/80 text-muted-foreground"
                                      : "bg-primary/15 text-primary"
                                  }`}
                                >
                                  {group.deviceLabel}
                                </span>
                              ) : null}
                              <span
                                className="hidden truncate font-mono text-xs text-muted-foreground sm:inline"
                                title={group.projectPath}
                              >
                                {group.projectPath}
                              </span>
                              <span className="num ml-auto shrink-0 rounded bg-secondary px-1.5 py-0.5 t-caption">
                                {group.items.length}
                              </span>
                            </button>
                            {isOpen ? renderSkillsMatrix(group.items) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : null}

              {/* Structured Collapsible Plugin Bundles, Nested Skill Packs & Slash Commands */}
              {skillScope === "plugin" || (skillScope === "all" && totalPluginSkills > 0) ? (
                <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-secondary/20 p-3">
                  <div className="flex items-center justify-between px-1">
                    <div>
                      <span className="text-sm font-medium text-foreground">
                        插件、技能包与斜杠命令（只读 · 按来源分组）
                      </span>
                      <p className="t-caption mt-0.5">
                        已自动过滤 Agent 内置与禁用插件；同属一个插件或技能目录的子技能已按包折叠归组
                      </p>
                    </div>
                    <span className="num t-caption">
                      {pluginSkillGroups.length} 组 · {totalPluginSkills} 项
                    </span>
                  </div>
                  {pluginSkillGroups.length === 0 ? (
                    <div className="rounded-md border border-dashed border-border bg-card py-10 text-center text-xs text-muted-foreground">
                      未发现匹配的外部插件、技能包或斜杠命令
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {pluginSkillGroups.map((grp) => {
                        const isOpen = q.length > 0 || expandedSkillGroups.has(grp.key);
                        const kindBadge =
                          grp.kind === "command"
                            ? "斜杠命令"
                            : grp.kind === "nested"
                              ? "技能包"
                              : "插件包";
                        return (
                          <div
                            key={grp.key}
                            className="overflow-hidden rounded-md border border-border bg-card"
                          >
                            <button
                              type="button"
                              aria-expanded={isOpen}
                              onClick={() =>
                                setExpandedSkillGroups((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(grp.key)) next.delete(grp.key);
                                  else next.add(grp.key);
                                  return next;
                                })
                              }
                              className="flex w-full items-center gap-2 bg-secondary/30 px-3.5 py-2.5 text-left transition-colors hover:bg-secondary/45"
                            >
                              {isOpen ? (
                                <IconChevronDown size={14} className="shrink-0 text-muted-foreground" />
                              ) : (
                                <IconChevronRight size={14} className="shrink-0 text-muted-foreground" />
                              )}
                              <ProviderMark tool={grp.tool} label={grp.toolLabel} size={14} />
                              <span className="truncate text-sm font-medium text-foreground">
                                {grp.groupName}
                              </span>
                              <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                {kindBadge}
                              </span>
                              {availableDevices.length > 1 ? (
                                <span
                                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                    grp.isLocal
                                      ? "bg-secondary/80 text-muted-foreground"
                                      : "bg-primary/15 text-primary"
                                  }`}
                                >
                                  {grp.deviceLabel}
                                </span>
                              ) : null}
                              <span className="num ml-auto shrink-0 rounded bg-secondary px-1.5 py-0.5 t-caption">
                                {grp.items.length} 项
                              </span>
                            </button>

                            {isOpen ? (
                              <div className="divide-y divide-border/60 border-t border-border/60">
                                {grp.items.map((sk) => {
                                  const skDevLabel = sk.deviceLabel || "本机";
                                  return (
                                    <HoverCard
                                      key={`${sk.device ?? "local"}:${sk.tool}:${sk.dirName ?? sk.name}:${sk.path}`}
                                      widthClassName="w-[380px] max-w-[92vw]"
                                      content={
                                        <div className="space-y-2">
                                          <div className="flex items-start justify-between gap-2">
                                            <span className="break-words text-xs font-semibold text-foreground">
                                              {sk.name}
                                            </span>
                                            <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                              {grp.groupName}
                                            </span>
                                          </div>
                                          {sk.description ? (
                                            <p className="text-[11px] leading-relaxed text-muted-foreground">
                                              {sk.description}
                                            </p>
                                          ) : null}
                                          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-[11px]">
                                            <dt className="text-muted-foreground">设备</dt>
                                            <dd className="text-foreground">{skDevLabel}</dd>
                                            <dt className="text-muted-foreground">来源分组</dt>
                                            <dd className="text-foreground">
                                              {grp.groupName}（{kindBadge} · 只读）
                                            </dd>
                                            {sk.path ? (
                                              <>
                                                <dt className="text-muted-foreground">路径</dt>
                                                <dd className="break-all font-mono text-[10px] text-foreground">
                                                  {sk.path}
                                                </dd>
                                              </>
                                            ) : null}
                                          </dl>
                                        </div>
                                      }
                                      trigger={
                                        <button
                                          type="button"
                                          onClick={() => void openSkillEditor(sk)}
                                          className="flex w-full items-center justify-between gap-3 py-2.5 pl-9 pr-3.5 text-left text-xs transition-colors hover:bg-secondary/35"
                                        >
                                          <div className="min-w-0 flex-1">
                                            <div className="flex flex-wrap items-center gap-2">
                                              <span className="truncate text-sm font-medium text-foreground">
                                                {sk.name}
                                              </span>
                                              <span className="rounded bg-secondary/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                                                {sk.dirName}
                                              </span>
                                            </div>
                                            {sk.description ? (
                                              <p className="mt-0.5 truncate text-muted-foreground">
                                                {sk.description}
                                              </p>
                                            ) : null}
                                          </div>
                                          <span className="hidden max-w-[220px] shrink-0 truncate font-mono text-[10px] text-muted-foreground sm:inline">
                                            {sk.path}
                                          </span>
                                        </button>
                                      }
                                    />
                                  );
                                })}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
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
        <section className="tp-well p-4">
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
                                  (m) => m.device === "local" && m.scope === "global" && m.tool === srv.tool && m.name === srv.name,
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
                disabled={mcpSaving}
                onClick={() => setMcpEditor(null)}
                className="text-muted-foreground hover:text-foreground"
              >
                <IconClose size={14} />
              </button>
            </div>

            <div className="grid gap-2.5 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <span className="text-muted-foreground">目标工具</span>
                <SingleSelect
                  ariaLabel="目标工具"
                  disabled={!mcpEditor.isNew}
                  value={mcpEditor.tool}
                  onChange={(nextTool) => {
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
                  options={writableMcpTools.map((c) => ({
                    value: c.id,
                    label: `${c.label} (${c.mcpFormat})`,
                    icon: <ProviderMark tool={c.id} size={13} />,
                  }))}
                  className="w-full"
                />
              </div>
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

              <div className="flex flex-col gap-1">
                <span className="text-muted-foreground">作用域</span>
                <SingleSelect
                  ariaLabel="作用域"
                  disabled={!mcpEditor.isNew}
                  value={mcpEditor.scope}
                  onChange={(nextScope) =>
                    setMcpEditor((p) =>
                      p ? { ...p, scope: nextScope === "project" ? "project" : "global" } : p,
                    )
                  }
                  options={[
                    { value: "global", label: "全局配置" },
                    { value: "project", label: "项目级配置" },
                  ]}
                  className="w-full"
                />
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-muted-foreground">传输协议</span>
                <SingleSelect
                  ariaLabel="传输协议"
                  value={mcpEditor.transport}
                  onChange={(nextTransport) =>
                    setMcpEditor((p) =>
                      p
                        ? {
                            ...p,
                            transport:
                              nextTransport === "http" || nextTransport === "sse"
                                ? nextTransport
                                : "stdio",
                          }
                        : p,
                    )
                  }
                  options={(editorToolCap?.mcpTransports ?? ["stdio", "http", "sse"]).map((tr) => ({
                    value: tr,
                    label: tr,
                  }))}
                  className="w-full"
                />
              </div>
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
                <span className="text-muted-foreground">命令行参数（每行一个，保留空格）</span>
                <textarea
                  rows={3}
                  value={mcpEditor.argsText}
                  onChange={(e) =>
                    setMcpEditor((p) => (p ? { ...p, argsText: e.target.value } : p))
                  }
                  placeholder={"-y\n@modelcontextprotocol/server-filesystem"}
                  className="py-1.5 rounded-md border border-border/80 bg-background px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary"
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
                disabled={mcpSaving || effectiveReadOnly}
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
                    effectiveReadOnly || mcpSaving ||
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
                <div className="flex flex-col gap-1">
                  <span className="text-muted-foreground">存放位置</span>
                  <SingleSelect
                    ariaLabel="存放位置"
                    value={skillEditor.tool}
                    onChange={(nextTool) =>
                      setSkillEditor((p) => (p ? { ...p, tool: nextTool } : p))
                    }
                    options={SKILL_APPS.map((a) => ({
                      value: a.id,
                      label: a.label,
                      icon: <ProviderMark tool={a.id} size={13} />,
                    }))}
                    className="w-full"
                  />
                </div>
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
              readOnly={effectiveReadOnly || skillEditor.readOnly}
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
              {!effectiveReadOnly && !skillEditor.readOnly ? (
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
              <div className="flex flex-col gap-1">
                <span className="text-muted-foreground">目标工具库</span>
                <SingleSelect
                  ariaLabel="目标工具库"
                  value={importSkillModal.targetTool}
                  onChange={(nextTool) =>
                    setImportSkillModal((p) => (p ? { ...p, targetTool: nextTool } : p))
                  }
                  options={SKILL_APPS.map((a) => ({
                    value: a.id,
                    label: a.label,
                    icon: <ProviderMark tool={a.id} size={13} />,
                  }))}
                  className="w-full"
                />
              </div>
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
                disabled={effectiveReadOnly || peerDiffDraft.existing?.writable === false}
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
                    argsText: srv.args.join("\n"),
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
