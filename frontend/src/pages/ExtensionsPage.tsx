import { useEffect, useMemo, useRef, useState } from "react";
import type {
  ExtensionDeviceOption,
  ExtensionsInventory,
  McpServerEntry,
  SkillDetail,
  SkillEntry,
} from "../types";
import {
  fetchExtensions,
  fetchJson,
  fetchSkillContent,
  registerHiddenCachePruner,
  WAKE_EVENT,
} from "../lib/api";
import { AnimatedCollapse } from "../components/AnimatedCollapse";
import { Button } from "../components/Button";
import { EmptyState } from "../components/EmptyState";
import { FilterDropdown, type FilterOption } from "../components/FilterDropdown";
import { HoverCard } from "../components/HoverCard";
import { Input } from "../components/Input";
import { MiddleTruncate } from "../components/MiddleTruncate";
import { Modal } from "../components/Modal";
import { ProviderMark } from "../components/ProviderMark";
import { SegmentedTabs } from "../components/SegmentedControl";
import { toast } from "../components/Toast";
import {
  IconCheck,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconFolder,
  IconLock,
  IconMonitor,
  IconRefresh,
  IconSearch,
  IconTerminal,
  KubaiDuotoneIcon,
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

const TOOL_ORDER: readonly string[] = [
  "shared",
  "claude-code",
  "codex",
  "gemini",
  "kimi-code",
  "dsh",
  "omp",
  "zcode",
  "antigravity",
  "cursor",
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

const MAX_INLINE_CHIPS = 6;

interface ExtensionsPageProps {
  /** Retained for caller compatibility; this view is strictly read-only. */
  readOnly?: boolean;
  initialSection?: ExtTab;
  onSectionChange?: (section: ExtTab) => void;
}

interface McpInventoryRow {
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

interface SkillInventoryRow {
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

interface SkillViewerState {
  title: string;
  entries: SkillEntry[];
  activeTool: string;
  content: string;
  path: string;
  loading: boolean;
  error: string | null;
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

const extensionsPageStore: {
  availableDevices: ExtensionDeviceOption[];
  peerManifests: SavedPeerManifests | null;
  devicesKey: string | null;
  data: ExtensionsInventory | null;
} = {
  availableDevices: [
    { id: "local", label: "本机", source: "local", device: "local", readOnly: true },
  ],
  peerManifests: null,
  devicesKey: null,
  data: null,
};
let extensionsPageMounted = 0;

registerHiddenCachePruner(() => extensionsPageMounted > 0, () => {
  extensionsPageStore.availableDevices = extensionsPageStore.availableDevices.filter(
    (d) => d.id === "local",
  );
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

function sortToolEntries<T extends { tool: string }>(entries: T[]): T[] {
  return [...entries].sort((a, b) => {
    const ia = TOOL_ORDER.indexOf(a.tool);
    const ib = TOOL_ORDER.indexOf(b.tool);
    if (ia !== -1 || ib !== -1) {
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    }
    return a.tool.localeCompare(b.tool);
  });
}

function filterGroups<T, G extends { items: T[] }>(groups: G[], matches: (item: T) => boolean) {
  return groups
    .map((group) => ({ ...group, items: group.items.filter(matches) }))
    .filter((group) => group.items.length > 0);
}

function useGroupExpansion(query: string) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const isOpen = (key: string) => (query ? !collapsed.has(key) : expanded.has(key));
  const toggle = (key: string) => {
    const update = query ? setCollapsed : setExpanded;
    update((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };
  return { isOpen, toggle };
}

function DevicePill({ isLocal, label }: { isLocal: boolean; label: string }) {
  return (
    <span className="tp-device-chip" data-local={isLocal ? "true" : "false"}>
      {isLocal ? <IconMonitor size={10} /> : <IconTerminal size={10} />}
      <span>{label}</span>
    </span>
  );
}

function ToolChipStrip({
  items,
  ariaLabel,
}: {
  items: { tool: string; label: string; disabled?: boolean }[];
  ariaLabel: string;
}) {
  const shown = items.slice(0, MAX_INLINE_CHIPS);
  const overflow = items.length - shown.length;
  return (
    <span
      className="flex flex-wrap items-center gap-1.5 sm:justify-end"
      aria-label={ariaLabel}
    >
      {shown.map((item) => (
        <span
          key={item.tool}
          className={`inline-flex h-[22px] shrink-0 items-center gap-1 rounded-md border border-border/70 bg-secondary/45 px-1.5 text-[11px] font-medium leading-none ${
            item.disabled ? "text-muted-foreground opacity-65" : "text-foreground/85"
          }`}
        >
          <ProviderMark tool={item.tool} label={item.label} size={12} />
          <span>
            {SHORT_TOOL_LABEL[item.tool] ?? item.label}
            {item.disabled ? " · 停用" : ""}
          </span>
        </span>
      ))}
      {overflow > 0 ? (
        <span className="num inline-flex h-[22px] shrink-0 items-center rounded-md bg-secondary/70 px-1.5 text-[10.5px] font-medium text-muted-foreground">
          +{overflow}
        </span>
      ) : null}
    </span>
  );
}

function mcpEndpointSummary(byTool: Record<string, McpServerEntry>, fallback: McpServerEntry): {
  text: string;
  diverged: boolean;
} {
  const entries = Object.values(byTool);
  const signatures = new Set(
    entries.map((srv) => `${srv.transport}|${srv.target}|${srv.args.join(" ")}`),
  );
  if (signatures.size > 1) {
    return {
      text: `${signatures.size} 种配置差异 · 点击查看各工具详情`,
      diverged: true,
    };
  }
  const sample = entries[0] ?? fallback;
  return {
    text: sample.args.length > 0 ? `${sample.target} ${sample.args.join(" ")}` : sample.target,
    diverged: false,
  };
}

export function ExtensionsPage({
  initialSection = "mcp",
  onSectionChange,
}: ExtensionsPageProps) {
  const [tab, setTabState] = useState<ExtTab>(initialSection);
  const [search, setSearch] = useState("");
  const [mcpScope, setMcpScope] = useState<McpScopeFilter>("all");
  const [skillScope, setSkillScope] = useState<SkillScopeFilter>("all");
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
  const [error, setError] = useState<string | null>(null);

  const [mcpDetail, setMcpDetail] = useState<McpInventoryRow | null>(null);
  const [skillViewer, setSkillViewer] = useState<SkillViewerState | null>(null);
  const [copiedSkill, setCopiedSkill] = useState(false);

  const includesLocal =
    selectedDevices.length === 0 || selectedDevices.includes("local");
  const loadRef = useRef<AbortController | null>(null);
  const activeKeyRef = useRef<string | null>(null);
  const skillSeq = useRef(0);
  const devicesKey = selectedDevices.join(",");

  useEffect(() => {
    setTabState(initialSection);
  }, [initialSection]);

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
      fetchJson<{ devices?: ExtensionDeviceOption[] }>("/api/extensions/devices", { signal }).catch(
        () => null,
      ),
      fetchJson<{ peers?: { device: string; enabled?: boolean; visible?: boolean }[] }>(
        "/api/remote-node",
        { signal },
      ).catch(() => null),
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
          devicesList = devRes.devices.map((d) => ({ ...d, readOnly: true }));
        } else {
          devicesList = [
            { id: "local", label: "本机", source: "local", device: "local", readOnly: true },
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

        const resolvedMap = new Map<string, ExtensionsInventory>();
        const failedLabels = [...missing];
        let remaining = effectiveTargets.length;
        setSyncingPeers(effectiveTargets.length > 1 ? effectiveTargets.length : 0);

        const flush = (isFinal: boolean) => {
          if (signal.aborted) return;
          const mergedMcp: McpServerEntry[] = [];
          const mergedSkills: SkillEntry[] = [];
          const mergedProjects = new Set<string>();

          for (const dev of effectiveTargets) {
            const inv = resolvedMap.get(dev.id);
            if (!inv) continue;
            for (const p of inv.authorizedProjects ?? []) mergedProjects.add(p);
            for (const srv of inv.mcpServers ?? []) {
              mergedMcp.push({
                ...srv,
                device: dev.id,
                deviceLabel: dev.label,
                writable: false,
              });
            }
            for (const sk of inv.skills ?? []) {
              if (isBuiltinAgentSkill(sk)) continue;
              mergedSkills.push({
                ...sk,
                device: dev.id,
                deviceLabel: dev.label,
                readOnly: true,
              });
            }
          }

          setDeviceWarnings([...failedLabels]);
          if (resolvedMap.size > 0) {
            const nextInv: ExtensionsInventory = {
              mcpServers: mergedMcp,
              skills: mergedSkills,
              tools: [],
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
    if (extensionsPageStore.devicesKey === devicesKey && extensionsPageStore.data) {
      setData(extensionsPageStore.data);
    }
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
              ? "WSL"
              : d.source === "manifest"
                ? "同步清单"
                : "远端",
        icon: (
          <IconMonitor
            size={12}
            className={d.source === "local" ? "text-muted-foreground" : "text-primary"}
          />
        ),
      })),
    [availableDevices],
  );

  const q = search.trim().toLowerCase();
  const mcpProjects = useGroupExpansion(q);
  const skillProjects = useGroupExpansion(q);
  const skillBundles = useGroupExpansion(q);
  const showDeviceBadge = availableDevices.length > 1 || selectedDevices.length > 0;

  const mcpInventory = useMemo(() => {
    const globalMap = new Map<string, McpInventoryRow>();
    const projectMap = new Map<
      string,
      {
        key: string;
        projectPath: string;
        device: string;
        deviceLabel: string;
        isLocal: boolean;
        rows: Map<string, McpInventoryRow>;
      }
    >();

    for (const srv of data?.mcpServers ?? []) {
      const devId = srv.device || "local";
      const devLabel = srv.deviceLabel || "本机";
      const isLocal = devId === "local";
      const isProject = srv.scope === "project" && Boolean(srv.projectPath);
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
        // Keep different devices (e.g. local vs wsl codegraph) as distinct adjacent rows.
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

    const sortRows = (a: McpInventoryRow, b: McpInventoryRow) =>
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
    return { globalRows, groups };
  }, [data]);

  const { globalMcpRows, projectMcpGroups, totalProjectMcp } = useMemo(() => {
    const matches = (row: McpInventoryRow) =>
      row.name.toLowerCase().includes(q) ||
      row.deviceLabel.toLowerCase().includes(q) ||
      Object.values(row.byTool).some(
        (srv) =>
          srv.target.toLowerCase().includes(q) ||
          srv.toolLabel.toLowerCase().includes(q) ||
          srv.projectPath?.toLowerCase().includes(q),
      );
    const { globalRows, groups } = mcpInventory;
    const projectMcpGroups = q ? filterGroups(groups, matches) : groups;
    return {
      globalMcpRows: q ? globalRows.filter(matches) : globalRows,
      projectMcpGroups,
      totalProjectMcp: projectMcpGroups.reduce((sum, g) => sum + g.items.length, 0),
    };
  }, [mcpInventory, q]);

  const skillInventory = useMemo(() => {
    const globalMap = new Map<string, SkillInventoryRow>();
    const projectMap = new Map<
      string,
      {
        key: string;
        projectPath: string;
        device: string;
        deviceLabel: string;
        isLocal: boolean;
        rows: Map<string, SkillInventoryRow>;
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
            isLocal,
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

    const sortSkillRows = (a: SkillInventoryRow, b: SkillInventoryRow) =>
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
      rows: [...globalMap.values()].sort(sortSkillRows),
      projGroups,
      bGroups,
    };
  }, [data]);

  const {
    globalSkillRows,
    projectSkillGroups,
    totalProjectSkills,
    pluginSkillGroups,
    totalPluginSkills,
  } = useMemo(() => {
    const matchesSkill = (sk: SkillEntry) =>
      sk.name.toLowerCase().includes(q) ||
      sk.dirName?.toLowerCase().includes(q) ||
      sk.description?.toLowerCase().includes(q) ||
      sk.groupName?.toLowerCase().includes(q) ||
      sk.projectPath?.toLowerCase().includes(q) ||
      sk.toolLabel.toLowerCase().includes(q) ||
      (sk.deviceLabel || "本机").toLowerCase().includes(q);
    const matchesRow = (row: SkillInventoryRow) => Object.values(row.byTool).some(matchesSkill);
    const { rows, projGroups, bGroups } = skillInventory;
    const projectSkillGroups = q ? filterGroups(projGroups, matchesRow) : projGroups;
    const pluginSkillGroups = q ? filterGroups(bGroups, matchesSkill) : bGroups;
    return {
      globalSkillRows: q ? rows.filter(matchesRow) : rows,
      projectSkillGroups,
      totalProjectSkills: projectSkillGroups.reduce((s, g) => s + g.items.length, 0),
      pluginSkillGroups,
      totalPluginSkills: pluginSkillGroups.reduce((s, g) => s + g.items.length, 0),
    };
  }, [skillInventory, q]);

  const loadSkillSource = async (entries: SkillEntry[], sk: SkillEntry) => {
    const seq = ++skillSeq.current;
    const dirName = sk.dirName ?? sk.name;
    const isRemote = Boolean(sk.device && sk.device !== "local");
    setCopiedSkill(false);
    const nextBase: SkillViewerState = {
      title: sk.name,
      entries,
      activeTool: sk.tool,
      content: "",
      path: sk.path ?? "",
      loading: !isRemote,
      error: null,
    };
    if (isRemote) {
      setSkillViewer({
        ...nextBase,
        content: sk.description || "（远端只读视图仅展示摘要元数据）",
      });
      return;
    }
    setSkillViewer(nextBase);
    try {
      const detail: SkillDetail = await fetchSkillContent(sk.tool, dirName, sk.path);
      if (seq !== skillSeq.current) return;
      setSkillViewer({
        ...nextBase,
        content: detail.content,
        loading: false,
      });
    } catch (err: unknown) {
      if (seq !== skillSeq.current) return;
      setSkillViewer({
        ...nextBase,
        content: sk.description ?? "",
        loading: false,
        error: `读取 SKILL.md 失败：${err instanceof Error ? err.message : "未知错误"}`,
      });
    }
  };

  const openSkillViewer = (entries: SkillEntry[]) => {
    const sorted = sortToolEntries(entries);
    if (sorted.length === 0) return;
    void loadSkillSource(sorted, sorted[0]!);
  };

  const renderMcpList = (rows: McpInventoryRow[], emptyText: string) => {
    if (rows.length === 0) {
      const searchTrimmed = search.trim();
      return (
        <div role="status" aria-live="polite" className="border-t border-border/60">
          <EmptyState
            size="row"
            title={searchTrimmed ? `没有匹配「${searchTrimmed}」的 MCP 配置` : emptyText}
            action={
              searchTrimmed ? (
                <Button variant="ghost" size="sm" onClick={() => setSearch("")}>
                  清除搜索
                </Button>
              ) : undefined
            }
          />
        </div>
      );
    }

    return (
      <div role="list" className="divide-y divide-border/55 border-t border-border/60">
        {rows.map((row) => {
          const toolEntries = sortToolEntries(Object.values(row.byTool));
          const enabledAny = toolEntries.some((srv) => !srv.disabled);
          const dotColor = enabledAny ? "bg-success" : "bg-muted-foreground/45";
          const summary = mcpEndpointSummary(row.byTool, row.sample);
          const envKeys = [...new Set(toolEntries.flatMap((e) => e.envKeys ?? []))];
          const headerKeys = [...new Set(toolEntries.flatMap((e) => e.headerKeys ?? []))];
          const chipItems = toolEntries.map((srv) => ({
            tool: srv.tool,
            label: srv.toolLabel,
            disabled: srv.disabled,
          }));
          const enabledSummary = toolEntries
            .map((srv) => `${SHORT_TOOL_LABEL[srv.tool] ?? srv.toolLabel}${srv.disabled ? "（已停用）" : ""}`)
            .join(" · ");

          const hoverContent = (
            <div className="space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} />
                  <span className="break-words text-xs font-semibold text-foreground">
                    {row.name}
                  </span>
                </div>
                <DevicePill isLocal={row.isLocal} label={row.deviceLabel} />
              </div>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-[11px]">
                <dt className="text-muted-foreground">作用域</dt>
                <dd className="text-foreground">
                  {row.scope === "project" ? "项目级" : "全局"}（只读）
                </dd>
                <dt className="text-muted-foreground">传输方式</dt>
                <dd className="font-mono text-foreground">{row.sample.transport}</dd>
                <dt className="text-muted-foreground">命令 / 端点</dt>
                <dd className="break-all font-mono text-[10px] text-foreground">{summary.text}</dd>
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
                <dt className="text-muted-foreground">配置工具</dt>
                <dd className="text-foreground">{enabledSummary}</dd>
              </dl>
            </div>
          );

          return (
            <div key={row.key} role="listitem">
              <HoverCard
                className="block w-full"
                widthClassName="w-[380px] max-w-[92vw]"
                content={hoverContent}
                trigger={
                  <button
                    type="button"
                    onClick={() => setMcpDetail(row)}
                    className="grid w-full grid-cols-1 gap-2 px-4 py-3 text-left transition-colors hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 sm:grid-cols-[minmax(0,1fr)_auto_18px] sm:items-center sm:gap-4"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`h-2 w-2 shrink-0 rounded-full ${dotColor}`} />
                        <span className="truncate text-[13px] font-medium text-foreground">
                          {row.name}
                        </span>
                        {showDeviceBadge ? (
                          <DevicePill isLocal={row.isLocal} label={row.deviceLabel} />
                        ) : null}
                        <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {row.sample.transport}
                        </span>
                        {!enabledAny ? (
                          <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            已停用
                          </span>
                        ) : null}
                      </div>
                      {summary.diverged ? (
                        <div className="mt-1 truncate pl-4 font-mono text-[11px] text-warning">
                          {summary.text}
                        </div>
                      ) : (
                        <MiddleTruncate
                          as="p"
                          text={summary.text}
                          maxChars={72}
                          className="mt-1 pl-4 font-mono text-[11px] text-muted-foreground"
                        />
                      )}
                    </div>

                    <ToolChipStrip
                      items={chipItems}
                      ariaLabel={`${row.name} 已配置工具：${enabledSummary}`}
                    />

                    <IconChevronRight
                      size={14}
                      className="hidden shrink-0 text-muted-foreground/70 sm:block"
                    />
                  </button>
                }
              />
            </div>
          );
        })}
      </div>
    );
  };

  const renderSkillsList = (rows: SkillInventoryRow[]) => {
    if (rows.length === 0) {
      const searchTrimmed = search.trim();
      return (
        <div role="status" aria-live="polite" className="border-t border-border/60">
          <EmptyState
            size="row"
            title={
              searchTrimmed
                ? `没有匹配「${searchTrimmed}」的本地 Skill`
                : "未发现本地 Skill 技能目录"
            }
            action={
              searchTrimmed ? (
                <Button variant="ghost" size="sm" onClick={() => setSearch("")}>
                  清除搜索
                </Button>
              ) : undefined
            }
          />
        </div>
      );
    }

    return (
      <div role="list" className="divide-y divide-border/55 border-t border-border/60">
        {rows.map((row) => {
          const toolEntries = sortToolEntries(Object.values(row.byTool));
          const hasShared = Boolean(row.byTool["shared"]);
          const chipItems = toolEntries.map((sk) => ({
            tool: sk.tool,
            label: sk.toolLabel,
          }));
          const toolSummary = toolEntries
            .map((sk) => SHORT_TOOL_LABEL[sk.tool] ?? sk.toolLabel)
            .join(" · ");

          const hoverContent = (
            <div className="space-y-2">
              <div className="flex items-start justify-between gap-2">
                <span className="break-words text-xs font-semibold text-foreground">
                  {row.name}
                </span>
                <DevicePill isLocal={row.isLocal} label={row.deviceLabel} />
              </div>
              {row.description ? (
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {row.description}
                </p>
              ) : null}
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-[11px]">
                <dt className="text-muted-foreground">目录名</dt>
                <dd className="break-all font-mono text-[10px] text-foreground">{row.dirName}</dd>
                <dt className="text-muted-foreground">已发现工具</dt>
                <dd className="text-foreground">{toolSummary}</dd>
                <dt className="text-muted-foreground">模式</dt>
                <dd className="text-foreground">只读</dd>
              </dl>
            </div>
          );

          return (
            <div key={row.key} role="listitem">
              <HoverCard
                className="block w-full"
                widthClassName="w-[380px] max-w-[92vw]"
                content={hoverContent}
                trigger={
                  <button
                    type="button"
                    onClick={() => openSkillViewer(toolEntries)}
                    className="grid w-full grid-cols-1 gap-2 px-4 py-3 text-left transition-colors hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40 sm:grid-cols-[minmax(0,1fr)_auto_18px] sm:items-center sm:gap-4"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-[13px] font-medium text-foreground">
                          {row.name}
                        </span>
                        {showDeviceBadge ? (
                          <DevicePill isLocal={row.isLocal} label={row.deviceLabel} />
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

                    <ToolChipStrip
                      items={chipItems}
                      ariaLabel={`${row.name} 已发现工具：${toolSummary}`}
                    />

                    <IconChevronRight
                      size={14}
                      className="hidden shrink-0 text-muted-foreground/70 sm:block"
                    />
                  </button>
                }
              />
            </div>
          );
        })}
      </div>
    );
  };

  const detailEntries = mcpDetail ? sortToolEntries(Object.values(mcpDetail.byTool)) : [];
  const detailEnvKeys = [...new Set(detailEntries.flatMap((e) => e.envKeys ?? []))];
  const detailHeaderKeys = [...new Set(detailEntries.flatMap((e) => e.headerKeys ?? []))];

  return (
    <div className="flex flex-col gap-4 pb-6">
      <section className="tp-well overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-border/60 px-5 py-4 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="tp-page-h1">拓展</h1>
              <SegmentedTabs<ExtTab>
                ariaLabel="扩展类型"
                value={tab}
                onChange={setTab}
                options={[
                  { value: "mcp", label: "MCP" },
                  { value: "skills", label: "Skills" },
                ]}
              />
              <span className="inline-flex items-center gap-1 rounded bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                <IconLock size={11} />
                <span>只读</span>
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {tab === "mcp"
                ? "只读查看各工具 MCP 服务器配置，不修改本地文件，密钥不回显"
                : "只读查看 .agents 与各工具 SKILL.md、插件与斜杠命令，不修改本地目录"}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {syncingPeers > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-secondary/50 px-2 py-0.5 text-[11px] text-muted-foreground">
                <IconRefresh size={11} className="icon-spin text-primary" />
                <span>同步远端中…</span>
              </span>
            ) : null}
            <Button
              size="md"
              disabled={loading || syncingPeers > 0}
              onClick={() => load(true)}
            >
              <IconRefresh
                size={13}
                className={loading || syncingPeers > 0 ? "icon-spin text-primary" : ""}
              />
              <span>刷新</span>
            </Button>
          </div>
        </div>

        <div className="flex flex-col gap-4 p-4">
          <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
            <div className="num flex flex-wrap items-center gap-2.5">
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
                <Input
                  inputSize="md"
                  type="text"
                  leadingIcon={<IconSearch size={13} />}
                  wrapperClassName="w-full"
                  aria-label={
                    tab === "mcp" ? "搜索 MCP 名称、命令或项目" : "搜索 Skill 名称、描述或目录"
                  }
                  autoComplete="off"
                  spellCheck={false}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={
                    tab === "mcp"
                      ? "搜索 MCP 名称、命令或项目…"
                      : "搜索 Skill 名称、描述或目录…"
                  }
                  className={search ? "pr-7" : ""}
                />
                {search ? (
                  <button
                    type="button"
                    aria-label="清除搜索"
                    onClick={() => setSearch("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    <IconClose size={12} />
                  </button>
                ) : null}
              </div>

              {tab === "mcp" ? (
                <SegmentedTabs<McpScopeFilter>
                  ariaLabel="MCP 范围"
                  value={mcpScope}
                  onChange={setMcpScope}
                  options={[
                    { value: "all", label: `全部 ${globalMcpRows.length + totalProjectMcp}` },
                    { value: "global", label: `全局 ${globalMcpRows.length}` },
                    { value: "project", label: `项目级 ${totalProjectMcp}` },
                  ]}
                />
              ) : (
                <SegmentedTabs<SkillScopeFilter>
                  ariaLabel="Skills 范围"
                  value={skillScope}
                  onChange={setSkillScope}
                  options={[
                    {
                      value: "all",
                      label: `全部 ${globalSkillRows.length + totalProjectSkills + totalPluginSkills}`,
                    },
                    { value: "global", label: `全局 ${globalSkillRows.length}` },
                    { value: "project", label: `项目级 ${totalProjectSkills}` },
                    { value: "plugin", label: `插件 / 技能包 ${totalPluginSkills}` },
                  ]}
                />
              )}
            </div>

            <span className="t-caption">点击条目只读查看详情</span>
          </div>

          {deviceWarnings.length > 0 ? (
            <div className="border-t border-border/60 py-2 text-xs text-warning">
              部分设备扩展暂不可达（已显示其余设备）：{deviceWarnings.join("、")}
            </div>
          ) : null}

          {error ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 py-2.5 text-xs text-destructive"
            >
              <span>{error}</span>
              <Button variant="surface" size="sm" onClick={() => load(true)}>
                <IconRefresh size={11} />
                <span>重试</span>
              </Button>
            </div>
          ) : null}
        </div>
      </section>

      <div
        aria-busy={loading}
        className={`min-w-0 transition-opacity duration-150 ${loading && data ? "opacity-65" : ""}`}
      >
        {loading && !data ? (
          <div className="space-y-3">
            <div className="skeleton h-40 w-full" />
            <div className="skeleton h-28 w-full" />
          </div>
        ) : tab === "mcp" ? (
          <div className="flex flex-col gap-4">
            {mcpScope === "all" || mcpScope === "global" ? (
              <section className="tp-well min-w-0 overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                  <div className="flex items-center gap-2">
                    <KubaiDuotoneIcon kind="shared" size={15} />
                    <h2 className="text-sm font-medium text-foreground">全局 MCP</h2>
                    <span className="num rounded bg-secondary px-1.5 py-0.5 t-caption font-medium">
                      {globalMcpRows.length}
                    </span>
                  </div>
                </div>
                {renderMcpList(globalMcpRows, "暂无全局 MCP 服务器配置")}
              </section>
            ) : null}

            {mcpScope === "all" || mcpScope === "project" ? (
              <section className="tp-well flex min-w-0 flex-col gap-2.5 overflow-hidden py-3">
                <div className="flex flex-wrap items-center justify-between gap-2 px-4">
                  <div className="flex items-center gap-2">
                    <KubaiDuotoneIcon kind="project" size={15} />
                    <h2 className="text-sm font-medium text-foreground">项目级 MCP</h2>
                    <span className="num text-xs text-muted-foreground">
                      {projectMcpGroups.length} 个项目 · {totalProjectMcp} 项
                    </span>
                  </div>
                </div>

                {projectMcpGroups.length === 0 ? (
                  <div role="status" aria-live="polite" className="border-t border-border/60">
                    <EmptyState
                      size="row"
                      title={
                        search.trim()
                          ? `没有匹配「${search.trim()}」的项目级 MCP 配置`
                          : "暂无项目级 MCP 配置（已扫描授权工作区下的 .mcp.json 等配置文件）"
                      }
                      action={
                        search.trim() ? (
                          <Button variant="ghost" size="sm" onClick={() => setSearch("")}>
                            清除搜索
                          </Button>
                        ) : undefined
                      }
                    />
                  </div>
                ) : (
                  <div className="divide-y divide-border/60 border-t border-border/60">
                    {projectMcpGroups.map((group) => {
                      const isOpen = mcpProjects.isOpen(group.key);
                      return (
                        <div key={group.key} className="min-w-0">
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            onClick={() => mcpProjects.toggle(group.key)}
                            className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-secondary/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
                          >
                            <IconChevronRight
                              size={14}
                              className={`shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-200 ${
                                isOpen ? "rotate-90" : ""
                              }`}
                            />
                            <IconFolder size={14} className="shrink-0 text-primary/80" />
                            <span className="truncate text-sm font-medium text-foreground">
                              {group.projectName}
                            </span>
                            {showDeviceBadge ? (
                              <DevicePill isLocal={group.isLocal} label={group.deviceLabel} />
                            ) : null}
                            <MiddleTruncate
                              text={group.projectPath}
                              maxChars={52}
                              className="hidden min-w-0 font-mono text-xs text-muted-foreground sm:inline"
                            />
                            <span className="num ml-auto shrink-0 rounded bg-secondary px-1.5 py-0.5 t-caption">
                              {group.items.length}
                            </span>
                          </button>
                          <AnimatedCollapse open={isOpen}>
                            {renderMcpList(group.items, "此项目暂无 MCP 配置")}
                          </AnimatedCollapse>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {skillScope === "all" || skillScope === "global" ? (
              <section className="tp-well min-w-0 overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                  <div className="flex items-center gap-2">
                    <KubaiDuotoneIcon kind="shared" size={15} />
                    <h2 className="text-sm font-medium text-foreground">全局 Skills</h2>
                    <span className="num rounded bg-secondary px-1.5 py-0.5 t-caption font-medium">
                      {globalSkillRows.length}
                    </span>
                  </div>
                </div>
                {renderSkillsList(globalSkillRows)}
              </section>
            ) : null}

            {skillScope === "project" ||
            (skillScope === "all" && projectSkillGroups.length > 0) ? (
              <section className="tp-well flex min-w-0 flex-col gap-2.5 overflow-hidden py-3">
                <div className="flex flex-wrap items-center justify-between gap-2 px-4">
                  <div className="flex items-center gap-2">
                    <KubaiDuotoneIcon kind="project" size={15} />
                    <h2 className="text-sm font-medium text-foreground">项目级 Skills</h2>
                    <span className="num text-xs text-muted-foreground">
                      {projectSkillGroups.length} 个项目 · {totalProjectSkills} 项
                    </span>
                  </div>
                </div>

                {projectSkillGroups.length === 0 ? (
                  <div role="status" aria-live="polite" className="border-t border-border/60">
                    <EmptyState
                      size="row"
                      title={
                        search.trim()
                          ? `没有匹配「${search.trim()}」的项目级 Skills`
                          : "暂无项目级 Skills（已扫描授权工作区下的 .agents/skills 等目录）"
                      }
                      action={
                        search.trim() ? (
                          <Button variant="ghost" size="sm" onClick={() => setSearch("")}>
                            清除搜索
                          </Button>
                        ) : undefined
                      }
                    />
                  </div>
                ) : (
                  <div className="divide-y divide-border/60 border-t border-border/60">
                    {projectSkillGroups.map((group) => {
                      const isOpen = skillProjects.isOpen(group.key);
                      return (
                        <div key={group.key} className="min-w-0">
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            onClick={() => skillProjects.toggle(group.key)}
                            className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-secondary/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
                          >
                            <IconChevronRight
                              size={14}
                              className={`shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-200 ${
                                isOpen ? "rotate-90" : ""
                              }`}
                            />
                            <IconFolder size={14} className="shrink-0 text-primary/80" />
                            <span className="truncate text-sm font-medium text-foreground">
                              {group.projectName}
                            </span>
                            {showDeviceBadge ? (
                              <DevicePill isLocal={group.isLocal} label={group.deviceLabel} />
                            ) : null}
                            <MiddleTruncate
                              text={group.projectPath}
                              maxChars={52}
                              className="hidden min-w-0 font-mono text-xs text-muted-foreground sm:inline"
                            />
                            <span className="num ml-auto shrink-0 rounded bg-secondary px-1.5 py-0.5 t-caption">
                              {group.items.length}
                            </span>
                          </button>
                          <AnimatedCollapse open={isOpen}>
                            {renderSkillsList(group.items)}
                          </AnimatedCollapse>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            ) : null}

            {skillScope === "plugin" || (skillScope === "all" && totalPluginSkills > 0) ? (
              <section className="tp-well flex min-w-0 flex-col gap-2.5 overflow-hidden py-3">
                <div className="flex items-center justify-between px-4">
                  <div className="flex items-start gap-2">
                    <KubaiDuotoneIcon kind="plugin" size={15} className="mt-0.5" />
                    <div>
                      <h2 className="text-sm font-medium text-foreground">
                        插件、技能包与斜杠命令
                      </h2>
                      <p className="t-caption mt-0.5">
                        已过滤内置与禁用插件，同属一个插件或技能目录的子技能按包折叠
                      </p>
                    </div>
                  </div>
                  <span className="num shrink-0 t-caption">
                    {pluginSkillGroups.length} 组 · {totalPluginSkills} 项
                  </span>
                </div>
                {pluginSkillGroups.length === 0 ? (
                  <div role="status" aria-live="polite" className="border-t border-border/60">
                    <EmptyState
                      size="row"
                      title={
                        search.trim()
                          ? `没有匹配「${search.trim()}」的插件、技能包或斜杠命令`
                          : "未发现外部插件、技能包或斜杠命令"
                      }
                      action={
                        search.trim() ? (
                          <Button variant="ghost" size="sm" onClick={() => setSearch("")}>
                            清除搜索
                          </Button>
                        ) : undefined
                      }
                    />
                  </div>
                ) : (
                  <div className="divide-y divide-border/60 border-t border-border/60">
                    {pluginSkillGroups.map((grp) => {
                      const isOpen = skillBundles.isOpen(grp.key);
                      const kindBadge =
                        grp.kind === "command"
                          ? "斜杠命令"
                          : grp.kind === "nested"
                            ? "技能包"
                            : "插件包";
                      return (
                        <div key={grp.key} className="min-w-0">
                          <button
                            type="button"
                            aria-expanded={isOpen}
                            onClick={() => skillBundles.toggle(grp.key)}
                            className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left transition-colors hover:bg-secondary/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
                          >
                            <IconChevronRight
                              size={14}
                              className={`shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-200 ${
                                isOpen ? "rotate-90" : ""
                              }`}
                            />
                            <ProviderMark tool={grp.tool} label={grp.toolLabel} size={14} />
                            <span className="truncate text-sm font-medium text-foreground">
                              {grp.groupName}
                            </span>
                            <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              {kindBadge}
                            </span>
                            {showDeviceBadge ? (
                              <DevicePill isLocal={grp.isLocal} label={grp.deviceLabel} />
                            ) : null}
                            <span className="num ml-auto shrink-0 rounded bg-secondary px-1.5 py-0.5 t-caption">
                              {grp.items.length} 项
                            </span>
                          </button>

                          <AnimatedCollapse open={isOpen}>
                            <div className="divide-y divide-border/60 border-t border-border/60">
                              {grp.items.map((sk) => (
                                <button
                                  key={`${sk.device ?? "local"}:${sk.tool}:${sk.dirName ?? sk.name}:${sk.path}`}
                                  type="button"
                                  onClick={() => openSkillViewer([sk])}
                                  className="grid w-full grid-cols-[minmax(0,1fr)_18px] items-center gap-3 py-2.5 pl-9 pr-4 text-left text-xs transition-colors hover:bg-secondary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
                                >
                                  <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="truncate text-[13px] font-medium text-foreground">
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
                                  <IconChevronRight
                                    size={14}
                                    className="shrink-0 text-muted-foreground/70"
                                  />
                                </button>
                              ))}
                            </div>
                          </AnimatedCollapse>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            ) : null}
          </div>
        )}
      </div>

      {/* Synced Peer Redacted Manifests (strictly read-only) */}
      {(peerManifests?.manifests.length ?? 0) > 0 ? (
        <section className="tp-well p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-medium text-foreground">
                对端同步的脱敏扩展清单（.mcp-skills.json）
              </h2>
              <p className="t-caption mt-0.5">只读展示对端同步的脱敏元数据，不含任何密钥明文</p>
            </div>
            <span className="t-caption num">{peerManifests?.manifests.length ?? 0} 台对端</span>
          </div>
          <div className="divide-y divide-border/60 border-t border-border/60">
            {peerManifests?.manifests.map((peer) => (
              <div key={peer.device} className="py-3 text-xs">
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-semibold text-foreground">{peer.device}</span>
                  <span className="num t-caption">
                    {peer.mcpServers.length} 个 MCP · {peer.skills.length} 个 Skills
                  </span>
                </div>
                {peer.mcpServers.length > 0 ? (
                  <div className="divide-y divide-border/60">
                    {peer.mcpServers.map((srv) => (
                      <div
                        key={`${peer.device}-${srv.tool}-${srv.name}`}
                        className="flex items-center justify-between gap-2 py-2"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate font-medium text-foreground">{srv.name}</span>
                            <span className="rounded bg-secondary px-1 py-0.5 font-mono text-[10px] text-muted-foreground">
                              {srv.toolLabel}
                            </span>
                            {srv.disabled ? (
                              <span className="rounded bg-secondary px-1 py-0.5 text-[10px] text-muted-foreground">
                                已停用
                              </span>
                            ) : null}
                          </div>
                          <MiddleTruncate
                            as="p"
                            text={srv.target}
                            maxChars={60}
                            className="font-mono text-[10px] text-muted-foreground"
                          />
                        </div>
                        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                          {srv.transport}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      {/* Read-only MCP Config Detail Modal */}
      {mcpDetail ? (
        <Modal
          labelledBy="mcp-detail-title"
          onClose={() => setMcpDetail(null)}
          widthClassName="max-w-xl"
          panelClassName="p-5 text-xs"
        >
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h2
                  id="mcp-detail-title"
                  className="break-all text-sm font-semibold text-foreground"
                >
                  {mcpDetail.name}
                </h2>
                <DevicePill isLocal={mcpDetail.isLocal} label={mcpDetail.deviceLabel} />
                <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {mcpDetail.sample.transport}
                </span>
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  <IconLock size={10} />
                  <span>只读</span>
                </span>
              </div>
              <Button
                variant="ghost"
                size="sm"
                aria-label="关闭 MCP 详情"
                onClick={() => setMcpDetail(null)}
                className="h-7 w-7 shrink-0 justify-center px-0 text-muted-foreground hover:text-foreground"
              >
                <IconClose size={14} />
              </Button>
            </div>

            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 border-y border-border/60 py-3 text-xs">
              <dt className="text-muted-foreground">作用域</dt>
              <dd className="text-foreground">
                {mcpDetail.scope === "project" ? "项目级" : "全局"}
              </dd>
              {mcpDetail.projectPath ? (
                <>
                  <dt className="text-muted-foreground">项目路径</dt>
                  <dd className="break-all font-mono text-[11px] text-foreground">
                    {mcpDetail.projectPath}
                  </dd>
                </>
              ) : null}
              {detailEnvKeys.length > 0 ? (
                <>
                  <dt className="text-muted-foreground">环境变量键</dt>
                  <dd className="break-all font-mono text-[11px] text-foreground">
                    {detailEnvKeys.join(", ")}
                  </dd>
                </>
              ) : null}
              {detailHeaderKeys.length > 0 ? (
                <>
                  <dt className="text-muted-foreground">请求头键</dt>
                  <dd className="break-all font-mono text-[11px] text-foreground">
                    {detailHeaderKeys.join(", ")}
                  </dd>
                </>
              ) : null}
            </dl>

            <div className="space-y-2">
              <h3 className="text-[11px] font-medium text-muted-foreground">
                各工具配置来源（{detailEntries.length}）
              </h3>
              <div className="divide-y divide-border/55 border-y border-border/55">
                {detailEntries.map((entry) => (
                  <div
                    key={`${entry.tool}:${entry.sourceFile ?? ""}`}
                    className="space-y-1 py-2.5 text-[11px]"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                        <ProviderMark tool={entry.tool} label={entry.toolLabel} size={13} />
                        <span>{entry.toolLabel}</span>
                      </span>
                      <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {entry.transport}
                      </span>
                      <span
                        className={
                          entry.disabled ? "text-muted-foreground" : "font-medium text-success"
                        }
                      >
                        {entry.disabled ? "已停用" : "已启用"}
                      </span>
                    </div>
                    <div className="break-all font-mono text-[11px] text-foreground/90">
                      {entry.args.length > 0 ? `${entry.target} ${entry.args.join(" ")}` : entry.target}
                    </div>
                    {entry.sourceFile ? (
                      <div className="break-all font-mono text-[10px] text-muted-foreground">
                        {entry.sourceFile}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>

            <div className="flex justify-end">
              <Button size="md" onClick={() => setMcpDetail(null)}>
                关闭
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}

      {/* Read-only Skill Viewer Modal */}
      {skillViewer ? (
        <Modal
          labelledBy="skill-viewer-title"
          onClose={() => setSkillViewer(null)}
          widthClassName="max-w-2xl"
          panelClassName="p-5 text-xs"
        >
          <div className="flex min-w-0 flex-col gap-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2
                    id="skill-viewer-title"
                    className="break-all text-sm font-semibold text-foreground"
                  >
                    {skillViewer.title}
                  </h2>
                  <span className="inline-flex shrink-0 items-center gap-1 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    <IconLock size={10} />
                    <span>只读</span>
                  </span>
                </div>
                {skillViewer.path ? (
                  <p className="mt-1 break-all font-mono text-[10.5px] text-muted-foreground">
                    {skillViewer.path}
                  </p>
                ) : null}
              </div>
              <Button
                variant="ghost"
                size="sm"
                aria-label="关闭 Skill 预览"
                onClick={() => setSkillViewer(null)}
                className="h-7 w-7 shrink-0 justify-center px-0 text-muted-foreground hover:text-foreground"
              >
                <IconClose size={14} />
              </Button>
            </div>

            {skillViewer.entries.length > 1 ? (
              <SegmentedTabs<string>
                ariaLabel="选择工具来源查看 SKILL.md"
                value={skillViewer.activeTool}
                onChange={(toolId) => {
                  const chosen = skillViewer.entries.find((e) => e.tool === toolId);
                  if (chosen) void loadSkillSource(skillViewer.entries, chosen);
                }}
                options={skillViewer.entries.map((e) => ({
                  value: e.tool,
                  label: SHORT_TOOL_LABEL[e.tool] ?? e.toolLabel,
                }))}
              />
            ) : null}

            {skillViewer.error ? (
              <p role="alert" className="break-words text-xs text-destructive">
                {skillViewer.error}
              </p>
            ) : null}

            {skillViewer.loading ? (
              <div className="skeleton h-64 w-full" />
            ) : (
              <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/70 bg-background p-3.5 font-mono text-[11.5px] leading-relaxed text-foreground">
                {skillViewer.content || "（文件为空）"}
              </pre>
            )}

            <div className="flex items-center justify-end gap-2">
              {!skillViewer.loading && skillViewer.content ? (
                <Button
                  variant="surface"
                  size="md"
                  onClick={() => {
                    navigator.clipboard
                      ?.writeText(skillViewer.content)
                      .then(() => {
                        setCopiedSkill(true);
                        toast.success("已复制 SKILL.md 内容");
                        setTimeout(() => setCopiedSkill(false), 1800);
                      })
                      .catch(() => {
                        toast.error("复制失败，请手动选中复制");
                      });
                  }}
                >
                  {copiedSkill ? <IconCheck size={12} className="text-success" /> : <IconCopy size={12} />}
                  <span>{copiedSkill ? "已复制" : "复制内容"}</span>
                </Button>
              ) : null}
              <Button size="md" onClick={() => setSkillViewer(null)}>
                关闭
              </Button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
