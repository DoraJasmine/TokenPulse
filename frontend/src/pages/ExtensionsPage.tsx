import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ExtensionsInventory, SkillDetail, SkillEntry } from "../types";
import {
  fetchExtensions,
  fetchSkillContent,
  registerHiddenCachePruner,
  WAKE_EVENT,
} from "../lib/api";
import { Button } from "../components/Button";
import { ProviderMark } from "../components/ProviderMark";
import { SafeMarkdown } from "../components/SafeMarkdown";
import { SegmentedTabs } from "../components/SegmentedControl";
import {
  IconCheck,
  IconClose,
  IconCopy,
  IconFileText,
  IconFolder,
  IconLock,
  IconRefresh,
  IconSearch,
  KubaiDuotoneIcon,
} from "../components/Icons";

type ExtTab = "mcp" | "skills";
type SkillScopeFilter = "all" | "global" | "project" | "plugin";

interface ExtensionsPageProps {
  readOnly?: boolean;
  initialSection?: ExtTab;
  onSectionChange?: (section: ExtTab) => void;
}

interface LocalSkillCardItem {
  id: string;
  dirName: string;
  name: string;
  description: string | null;
  scope: "global" | "project" | "plugin";
  scopeLabel: string;
  sourceGroup: string;
  projectPath: string | null;
  tools: string[];
  entriesByTool: Record<string, SkillEntry>;
  primaryEntry: SkillEntry;
}

const SHORT_TOOL_LABEL: Record<string, string> = {
  shared: ".agents",
  "claude-code": "Claude",
  codex: "Codex",
  gemini: "Gemini",
  "kimi-code": "Kimi",
  dsh: "dsh",
  omp: "OMP",
  zcode: "ZCode",
  antigravity: "Antigravity",
  cursor: "Cursor",
};

const TOOL_ORDER = [
  "shared",
  "claude-code",
  "codex",
  "antigravity",
  "kimi-code",
  "gemini",
  "omp",
  "dsh",
  "zcode",
  "cursor",
];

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

function stripFrontmatter(raw: string): string {
  const trimmed = raw.replace(/^\uFEFF/, "");
  const match = trimmed.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  if (!match) return trimmed;
  return trimmed.slice(match[0].length).trimStart();
}

function sortTools(tools: string[]): string[] {
  return [...tools].sort((a, b) => {
    const ia = TOOL_ORDER.indexOf(a);
    const ib = TOOL_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  });
}

// Module-level cache so returning to Local Skills renders immediately without flicker.
const localSkillsStore: {
  data: ExtensionsInventory | null;
  detailCache: Map<string, SkillDetail>;
} = {
  data: null,
  detailCache: new Map(),
};
let localSkillsMounted = 0;

registerHiddenCachePruner(() => localSkillsMounted > 0, () => {
  localSkillsStore.data = null;
  localSkillsStore.detailCache.clear();
});

export function ExtensionsPage({ onSectionChange }: ExtensionsPageProps) {
  const [data, setData] = useState<ExtensionsInventory | null>(() => localSkillsStore.data);
  const [loading, setLoading] = useState<boolean>(() => !localSkillsStore.data);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scopeFilter, setScopeFilter] = useState<SkillScopeFilter>("all");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedToolOverride, setSelectedToolOverride] = useState<string | null>(null);
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailRetrySeq, setDetailRetrySeq] = useState(0);
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const forceRefreshRef = useRef(false);
  const readerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    onSectionChange?.("skills");
  }, [onSectionChange]);

  useEffect(() => {
    localSkillsMounted += 1;
    const onWake = () => setRefreshSeq((n) => n + 1);
    const onSse = (event: Event) => {
      const ev = (event as CustomEvent<{ type?: string }>).detail;
      if (ev?.type === "extensions-updated") {
        localSkillsStore.detailCache.clear();
        setRefreshSeq((n) => n + 1);
      }
    };
    window.addEventListener(WAKE_EVENT, onWake);
    window.addEventListener("dm:sse", onSse);
    return () => {
      localSkillsMounted = Math.max(0, localSkillsMounted - 1);
      window.removeEventListener(WAKE_EVENT, onWake);
      window.removeEventListener("dm:sse", onSse);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const force = forceRefreshRef.current;
    forceRefreshRef.current = false;
    if (!localSkillsStore.data) setLoading(true);
    else setRefreshing(true);
    setError(null);

    fetchExtensions(controller.signal, force)
      .then((inv) => {
        if (controller.signal.aborted) return;
        localSkillsStore.data = inv;
        setData(inv);
        setLoading(false);
        setRefreshing(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "扫描本机 Skills 失败");
        setLoading(false);
        setRefreshing(false);
      });

    return () => controller.abort();
  }, [refreshSeq]);

  const allSkills = useMemo<LocalSkillCardItem[]>(() => {
    const raw = (data?.skills ?? []).filter(
      (sk) => (!sk.device || sk.device === "local") && !isBuiltinAgentSkill(sk),
    );
    const map = new Map<string, LocalSkillCardItem>();

    for (const sk of raw) {
      const dirName = sk.dirName ?? sk.name;
      const isProject = sk.scope === "project" && Boolean(sk.projectPath);
      const isPlugin = !isProject && isPluginOrCommandSkill(sk);
      const scope: "global" | "project" | "plugin" = isProject
        ? "project"
        : isPlugin
          ? "plugin"
          : "global";
      const cleanProj = isProject && sk.projectPath ? stripVerbatimPrefix(sk.projectPath) : null;
      const scopeLabel =
        scope === "global"
          ? "全局"
          : scope === "project"
            ? "项目级"
            : sk.kind === "command"
              ? "命令"
              : "插件包";
      const sourceGroup =
        scope === "project" && cleanProj
          ? `项目 · ${projectBaseName(cleanProj)}`
          : scope === "plugin"
            ? sk.groupName || sk.toolLabel || "插件技能包"
            : sk.tool === "shared"
              ? "共享技能库 (.agents)"
              : `${SHORT_TOOL_LABEL[sk.tool] ?? sk.toolLabel} 全局目录`;

      const groupKey =
        scope === "project"
          ? `project::${cleanProj ?? ""}::${dirName}`
          : scope === "plugin"
            ? `plugin::${sk.groupName ?? sk.tool}::${dirName}`
            : `global::${dirName}`;

      let card = map.get(groupKey);
      if (!card) {
        card = {
          id: groupKey,
          dirName,
          name: sk.name,
          description: sk.description ?? null,
          scope,
          scopeLabel,
          sourceGroup,
          projectPath: cleanProj,
          tools: [sk.tool],
          entriesByTool: { [sk.tool]: sk },
          primaryEntry: sk,
        };
        map.set(groupKey, card);
      } else {
        if (!card.description && sk.description) card.description = sk.description;
        if (!card.entriesByTool[sk.tool]) {
          card.entriesByTool[sk.tool] = sk;
          card.tools = sortTools([...card.tools, sk.tool]);
        }
        // Prefer `.agents` shared entry as primary source label when present.
        if (sk.tool === "shared" && card.primaryEntry.tool !== "shared") {
          card.primaryEntry = sk;
          if (scope === "global") card.sourceGroup = "共享技能库 (.agents)";
        }
      }
    }

    const scopeOrder = { global: 0, project: 1, plugin: 2 };
    return [...map.values()].sort(
      (a, b) =>
        scopeOrder[a.scope] - scopeOrder[b.scope] ||
        a.name.localeCompare(b.name, "zh-CN"),
    );
  }, [data?.skills]);

  const counts = useMemo(() => {
    let global = 0;
    let project = 0;
    let plugin = 0;
    for (const sk of allSkills) {
      if (sk.scope === "global") global += 1;
      else if (sk.scope === "project") project += 1;
      else plugin += 1;
    }
    return { all: allSkills.length, global, project, plugin };
  }, [allSkills]);

  const filteredSkills = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allSkills.filter((sk) => {
      if (scopeFilter !== "all" && sk.scope !== scopeFilter) return false;
      if (!q) return true;
      return (
        sk.name.toLowerCase().includes(q) ||
        sk.dirName.toLowerCase().includes(q) ||
        (sk.description?.toLowerCase().includes(q) ?? false) ||
        sk.sourceGroup.toLowerCase().includes(q) ||
        (sk.projectPath?.toLowerCase().includes(q) ?? false) ||
        Object.values(sk.entriesByTool).some(
          (entry) =>
            entry.path.toLowerCase().includes(q) ||
            entry.toolLabel.toLowerCase().includes(q),
        )
      );
    });
  }, [allSkills, scopeFilter, search]);

  const selectedSkill = useMemo(() => {
    if (filteredSkills.length === 0) return null;
    if (selectedId) {
      const found = filteredSkills.find((s) => s.id === selectedId);
      if (found) return found;
    }
    return filteredSkills[0] ?? null;
  }, [filteredSkills, selectedId]);

  const activeEntry = useMemo<SkillEntry | null>(() => {
    if (!selectedSkill) return null;
    if (selectedToolOverride && selectedSkill.entriesByTool[selectedToolOverride]) {
      return selectedSkill.entriesByTool[selectedToolOverride]!;
    }
    return selectedSkill.primaryEntry;
  }, [selectedSkill, selectedToolOverride]);

  // Fetch read-only SKILL.md content whenever the active skill entry changes.
  useEffect(() => {
    if (!activeEntry) {
      setDetail(null);
      setDetailLoading(false);
      setDetailError(null);
      return;
    }
    const dirName = activeEntry.dirName ?? activeEntry.name;
    const cacheKey = `${activeEntry.tool}::${dirName}::${activeEntry.path}`;
    const cached = localSkillsStore.detailCache.get(cacheKey);
    if (cached && detailRetrySeq === 0) {
      setDetail(cached);
      setDetailLoading(false);
      setDetailError(null);
      return;
    }

    const controller = new AbortController();
    setDetailLoading(true);
    setDetailError(null);

    fetchSkillContent(activeEntry.tool, dirName, activeEntry.path, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        localSkillsStore.detailCache.set(cacheKey, res);
        setDetail(res);
        setDetailLoading(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setDetail(null);
        setDetailError(err instanceof Error ? err.message : "读取 SKILL.md 内容失败");
        setDetailLoading(false);
      });

    return () => controller.abort();
  }, [activeEntry, detailRetrySeq]);

  const handleCopyPath = useCallback((pathText: string) => {
    navigator.clipboard
      ?.writeText(pathText)
      .then(() => {
        setCopiedNotice("已复制 SKILL.md 路径");
        window.setTimeout(() => setCopiedNotice(null), 1800);
      })
      .catch(() => {
        setCopiedNotice("复制失败，请手动选中路径");
        window.setTimeout(() => setCopiedNotice(null), 2200);
      });
  }, []);

  const handleRescan = () => {
    forceRefreshRef.current = true;
    localSkillsStore.detailCache.clear();
    setRefreshSeq((n) => n + 1);
  };

  const handleSelectCard = (card: LocalSkillCardItem) => {
    setSelectedId(card.id);
    setSelectedToolOverride(null);
    setDetailRetrySeq(0);
    if (window.innerWidth < 1280) {
      window.requestAnimationFrame(() => {
        readerRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    }
  };

  const cleanBody = useMemo(
    () => (detail?.content ? stripFrontmatter(detail.content) : ""),
    [detail?.content],
  );

  const scopeIconKind = (scope: "global" | "project" | "plugin") =>
    scope === "global" ? "shared" : scope === "project" ? "project" : "plugin";

  return (
    <div className="space-y-4 pb-6">
      {/* Page Header */}
      <header className="tp-page-head">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <h1 className="tp-page-h1">本地 Skills</h1>
          <span className="tp-tag tp-tag-soft">
            <IconLock size={10} />
            <span>仅浏览本机已安装 · 只读</span>
          </span>
          <span className="text-xs text-muted-foreground">
            自动扫描本机 .agents 共享库、工具与工作区目录，不提供网页修改
          </span>
        </div>
        <div className="flex items-center gap-2">
          {copiedNotice ? (
            <span role="status" className="tp-tag tp-tag-success">
              <IconCheck size={10} />
              <span>{copiedNotice}</span>
            </span>
          ) : null}
          <Button
            variant="surface"
            size="md"
            disabled={loading || refreshing}
            onClick={handleRescan}
          >
            <IconRefresh size={12} className={loading || refreshing ? "icon-spin text-primary" : ""} />
            <span>{loading || refreshing ? "扫描中…" : "重新扫描"}</span>
          </Button>
        </div>
      </header>

      {/* Canvas Filter Bar */}
      <div className="tp-canvas-bar">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs<SkillScopeFilter>
            ariaLabel="按本地 Skill 范围筛选"
            value={scopeFilter}
            onChange={setScopeFilter}
            options={[
              { value: "all", label: `全部 ${counts.all}` },
              { value: "global", label: `全局 ${counts.global}` },
              { value: "project", label: `项目级 ${counts.project}` },
              { value: "plugin", label: `插件包 ${counts.plugin}` },
            ]}
          />
          <div className="relative w-full sm:w-[256px]">
            <IconSearch
              size={12}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              spellCheck={false}
              autoComplete="off"
              aria-label="搜索本机 Skill 名称、用途或路径"
              placeholder="搜索本机 Skill 名称、用途或路径…"
              className="h-[30px] w-full rounded-[var(--control-radius)] border border-border/80 bg-[hsl(var(--control-surface))] pl-7 pr-7 text-xs text-foreground transition-colors placeholder:text-muted-foreground/70 focus-visible:border-primary/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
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
        </div>
        <span className="num text-[11px] text-muted-foreground">
          已隐藏未安装工具 · 共发现 {counts.all} 项
        </span>
      </div>

      {/* Error Banner */}
      {error ? (
        <div
          role="alert"
          className="tp-well flex flex-wrap items-center justify-between gap-2 border border-destructive/30 px-4 py-3 text-xs text-destructive"
        >
          <span>扫描本机 Skills 失败：{error}</span>
          <Button variant="surface" size="sm" onClick={handleRescan}>
            重试
          </Button>
        </div>
      ) : null}

      {/* Loading Skeleton */}
      {loading && !data ? (
        <div
          role="status"
          aria-busy="true"
          aria-label="正在扫描本机 Skills"
          className="grid grid-cols-1 items-start gap-[18px] xl:grid-cols-[minmax(0,1.3fr)_410px]"
        >
          <div className="grid grid-cols-1 gap-[13px] md:grid-cols-2">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div key={idx} className="skeleton h-[132px] w-full rounded-[var(--radius)]" />
            ))}
          </div>
          <div className="skeleton h-[420px] w-full rounded-[var(--radius)]" />
        </div>
      ) : null}

      {/* Empty States */}
      {!loading && data && filteredSkills.length === 0 ? (
        <section className="tp-well flex flex-col items-center justify-center gap-2.5 px-6 py-14 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-foreground/[0.05]">
            <KubaiDuotoneIcon kind="shared" size={22} />
          </div>
          <h2 className="text-sm font-semibold text-foreground">
            {allSkills.length === 0 ? "本机暂未检测到已安装的 Skills" : "没有匹配的本机 Skill"}
          </h2>
          <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
            {allSkills.length === 0
              ? "TokenPulse 会自动扫描本机 ~/.agents/skills、各工具 skills 目录及授权工作区下的 SKILL.md 文件。"
              : "尝试调整关键词或切换范围筛选条件，重新浏览本机已安装技能。"}
          </p>
          {allSkills.length > 0 ? (
            <Button
              variant="surface"
              size="md"
              onClick={() => {
                setScopeFilter("all");
                setSearch("");
              }}
            >
              清除筛选
            </Button>
          ) : (
            <Button variant="surface" size="md" onClick={handleRescan}>
              <IconRefresh size={12} />
              <span>重新扫描</span>
            </Button>
          )}
        </section>
      ) : null}

      {/* Direction A Main Layout: 2-Col Spacious Skill Gallery + Sticky SKILL.md Reader */}
      {!loading && filteredSkills.length > 0 && selectedSkill && activeEntry ? (
        <div className="grid grid-cols-1 items-start gap-[18px] xl:grid-cols-[minmax(0,1.3fr)_410px]">
          {/* Left 2-Column Gallery */}
          <div className="grid grid-cols-1 items-start gap-[13px] md:grid-cols-2">
            {filteredSkills.map((sk) => {
              const isSelected = sk.id === selectedSkill.id;
              return (
                <button
                  key={sk.id}
                  type="button"
                  aria-pressed={isSelected}
                  data-selected={isSelected ? "true" : undefined}
                  onClick={() => handleSelectCard(sk)}
                  className={`group flex min-w-0 flex-col gap-2.5 px-[18px] py-4 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/45 ${
                    isSelected ? "tp-well tp-surface-active" : "tp-well-interactive"
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2">
                      <KubaiDuotoneIcon kind={scopeIconKind(sk.scope)} size={18} />
                      <strong className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-foreground">
                        {sk.name}
                      </strong>
                    </span>
                    <span
                      className={`tp-tag ${
                        sk.scope === "global" ? "tp-tag-primary" : "tp-tag-soft"
                      }`}
                    >
                      {sk.scopeLabel}
                    </span>
                  </div>

                  <p className="line-clamp-2 min-h-[37px] text-xs leading-[1.55] text-muted-foreground">
                    {sk.description || "未在 SKILL.md frontmatter 中填写用途描述，点击右侧查看正文说明。"}
                  </p>

                  <div className="flex w-full items-center justify-between gap-2 border-t border-border/45 pt-2.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
                      {sk.tools.slice(0, 4).map((tool) => (
                        <span
                          key={tool}
                          className="inline-flex items-center gap-1 whitespace-nowrap text-[11px] font-medium text-foreground/80"
                        >
                          <ProviderMark tool={tool} label={SHORT_TOOL_LABEL[tool] ?? tool} size={13} />
                          <span>{SHORT_TOOL_LABEL[tool] ?? tool}</span>
                        </span>
                      ))}
                      {sk.tools.length > 4 ? (
                        <span className="num text-[10.5px] text-muted-foreground">
                          +{sk.tools.length - 4}
                        </span>
                      ) : null}
                    </div>
                    {sk.scope === "project" && sk.projectPath ? (
                      <span
                        title={sk.projectPath}
                        className="inline-flex max-w-[120px] shrink-0 items-center gap-1 truncate text-[10.5px] text-muted-foreground"
                      >
                        <IconFolder size={10} className="shrink-0" />
                        <span className="truncate">{projectBaseName(sk.projectPath)}</span>
                      </span>
                    ) : sk.scope === "plugin" ? (
                      <span className="max-w-[120px] shrink-0 truncate text-[10.5px] text-muted-foreground">
                        {sk.sourceGroup}
                      </span>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Right Sticky Read-Only SKILL.md Reader */}
          <aside
            ref={readerRef}
            aria-label={`${selectedSkill.name} 文档阅读器`}
            className="tp-well flex min-w-0 flex-col gap-3 px-5 py-[18px] xl:sticky top-14 [.shell-sidebar_&]:top-0 xl:max-h-[calc(100dvh-120px)]"
          >
            <div className="flex items-start justify-between gap-2.5 border-b border-border/45 pb-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <KubaiDuotoneIcon kind={scopeIconKind(selectedSkill.scope)} size={18} />
                  <h2 className="truncate text-[15px] font-semibold tracking-[-0.015em] text-foreground">
                    {selectedSkill.name}
                  </h2>
                </div>
                <p className="mt-1 truncate text-[11px] text-muted-foreground">
                  {selectedSkill.sourceGroup} · {selectedSkill.scopeLabel} · 只读预览
                </p>
              </div>
              <Button
                variant="surface"
                size="sm"
                onClick={() => handleCopyPath(detail?.path || stripVerbatimPrefix(activeEntry.path))}
              >
                <IconCopy size={11} />
                <span>复制路径</span>
              </Button>
            </div>

            {/* Installed tool selector (static badge when single tool; switcher when installed in multiple tools) */}
            <div className="flex flex-wrap items-center gap-1.5">
              {selectedSkill.tools.length > 1
                ? selectedSkill.tools.map((tool) => {
                    const isCurrent = activeEntry.tool === tool;
                    return (
                      <button
                        key={tool}
                        type="button"
                        aria-pressed={isCurrent}
                        onClick={() => {
                          setSelectedToolOverride(tool);
                          setDetailRetrySeq(0);
                        }}
                        className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                          isCurrent
                            ? "bg-primary/12 text-accent-foreground"
                            : "text-foreground/80 hover:bg-foreground/[0.05]"
                        }`}
                      >
                        <ProviderMark tool={tool} label={SHORT_TOOL_LABEL[tool] ?? tool} size={13} />
                        <span>{SHORT_TOOL_LABEL[tool] ?? tool}</span>
                      </button>
                    );
                  })
                : selectedSkill.tools.map((tool) => (
                    <span
                      key={tool}
                      className="inline-flex items-center gap-1.5 px-1 py-0.5 text-[11px] font-medium text-foreground/80"
                    >
                      <ProviderMark tool={tool} label={SHORT_TOOL_LABEL[tool] ?? tool} size={13} />
                      <span>{SHORT_TOOL_LABEL[tool] ?? tool}</span>
                    </span>
                  ))}
            </div>

            {/* Monospace Local Disk Path */}
            <div className="break-all border-y border-border/45 py-2 font-mono text-[10.5px] leading-relaxed text-muted-foreground select-text">
              {detail?.path ? stripVerbatimPrefix(detail.path) : stripVerbatimPrefix(activeEntry.path)}
            </div>

            {/* Markdown Reader Body */}
            <div className="thin-scroll min-h-[160px] flex-1 overflow-y-auto overscroll-contain pr-1 select-text">
              {detailLoading ? (
                <div className="space-y-2.5 py-2" role="status" aria-busy="true" aria-label="正在读取 SKILL.md">
                  <div className="skeleton h-4 w-3/5" />
                  <div className="skeleton h-3 w-full" />
                  <div className="skeleton h-3 w-11/12" />
                  <div className="skeleton h-16 w-full" />
                  <div className="skeleton h-3 w-4/5" />
                </div>
              ) : detailError ? (
                <div role="alert" className="space-y-2 border-l-2 border-destructive/60 pl-3 py-1 text-xs">
                  <div className="flex items-center gap-1.5 font-medium text-foreground">
                    <IconFileText size={13} className="text-destructive" />
                    <span>暂无法读取完整 SKILL.md 正文</span>
                  </div>
                  <p className="leading-relaxed text-destructive">
                    {detailError}
                  </p>
                  {selectedSkill.description ? (
                    <p className="leading-relaxed text-muted-foreground">
                      摘要：{selectedSkill.description}
                    </p>
                  ) : null}
                  <Button
                    variant="surface"
                    size="sm"
                    onClick={() => setDetailRetrySeq((n) => n + 1)}
                  >
                    <IconRefresh size={11} />
                    <span>重试读取</span>
                  </Button>
                </div>
              ) : cleanBody ? (
                <SafeMarkdown
                  text={cleanBody}
                  softBreaks="space"
                  className="space-y-2.5 text-[12.5px] leading-[1.68] text-foreground/90"
                />
              ) : (
                <div className="space-y-1.5 py-4 text-xs text-muted-foreground">
                  <p className="font-medium text-foreground">仅包含 Frontmatter 元数据</p>
                  <p className="leading-relaxed">
                    {selectedSkill.description || "该 SKILL.md 暂未编写正文说明内容。"}
                  </p>
                </div>
              )}
            </div>
          </aside>
        </div>
      ) : null}
    </div>
  );
}
