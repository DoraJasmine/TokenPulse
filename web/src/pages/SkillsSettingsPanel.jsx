import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FolderOpen, Pencil, Plus, RefreshCw, Search, Trash2 } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import HubDeviceBar from "@/components/HubDeviceBar";
import { HubGlobalSection, HubProjectSection, HubScopeTabs } from "@/components/HubSections";
import { ProviderMark } from "@/components/usage/ProviderMark";
import {
  applyConfigManifest,
  applySkillsMatrix,
  deleteSkill,
  fetchHubPeers,
  fetchSkillsHub,
  importSkillFromPath,
  importSkills,
  saveSkill,
  setSkillsSyncMethod,
  syncConfigManifest,
} from "@/lib/backend";
import { isToolHidden } from "@/lib/tool-visibility";
import { cn } from "@/lib/utils";

const emptyForm = (projects = []) => ({
  directory: "",
  name: "",
  description: "",
  sourceDir: "",
  scope: "global",
  projectPath: projects[0]?.path || "",
  projectName: projects[0]?.name || "",
  apps: {},
  baseSkill: null,
});

function formFromSkill(skill) {
  return {
    directory: skill.directory || skill.id || "",
    name: skill.name || skill.directory || "",
    description: skill.description || "",
    sourceDir: "",
    scope: skill.scope === "project" ? "project" : "global",
    projectPath: skill.projectPath || "",
    projectName: skill.projectName || "",
    apps: { ...(skill.apps || {}) },
    baseSkill: skill,
  };
}

function sourceLabel(skill, t) {
  if (skill?.repoOwner && skill?.repoName) return `${skill.repoOwner}/${skill.repoName}`;
  if (skill?.source && skill.source !== "local") return skill.source;
  return t("skillsSourceLocal");
}

function isRepoSkill(skill) {
  return Boolean((skill?.repoOwner && skill?.repoName) || (skill?.source && skill.source !== "local"));
}

function pickSkillDescription(skill, locale) {
  if (!skill) return "";
  if (locale === "zh" && skill.descriptionZh) return skill.descriptionZh;
  if (locale === "en" && skill.descriptionEn) return skill.descriptionEn;
  return skill.description || skill.descriptionZh || skill.descriptionEn || "";
}

/**
 * Skills enable matrix — CC Switch-style Installed/Repos/skills.sh tabs, compact
 * unmanaged bar with selectable import modal, source pills, per-app icon counts,
 * and full add/edit/import/delete/syncMethod parity with MCP.
 */
function SkillDetailCard({ skill, visibleApps, t, locale = "zh" }) {
  const enabledAppLabels = (visibleApps || [])
    .filter((a) => skill?.apps?.[a.id] === true)
    .map((a) => a.label);
  if (!enabledAppLabels.length && skill?.appId) {
    enabledAppLabels.push(skill.appId);
  }
  const scopeText =
    skill?.scope === "project"
      ? `${t("hubScopeProject")} · ${skill.projectName || ""}`
      : skill?.scope === "plugin"
        ? `${t("hubPluginTag")}${skill.sourceLabel ? ` · ${skill.sourceLabel}` : ""}`
        : skill?.kind === "nested" && skill?.parentDirectory
          ? `${t("skillsNestedTag")} · ${skill.parentDirectory}`
          : t("hubScopeGlobal");
  const repoText =
    skill?.repoOwner && skill?.repoName
      ? `${skill.repoOwner}/${skill.repoName}`
      : skill?.source && skill.source !== "local"
        ? skill.source
        : "";
  const diskPath = skill?.livePath || skill?.sourcePath || skill?.ssotPath || "";
  const descText = pickSkillDescription(skill, locale);

  return (
    <div className="space-y-2 text-xs">
      <div className="space-y-0.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-sm text-foreground break-words">
            {skill?.name || skill?.directory}
          </span>
          {skill?.version ? (
            <span className="text-[11px] text-muted-foreground">v{skill.version}</span>
          ) : null}
        </div>
        {skill?.directory && skill?.name && skill.name !== skill.directory ? (
          <div className="font-mono text-[11px] text-muted-foreground break-all">{skill.directory}</div>
        ) : null}
      </div>
      {descText ? (
        <p className="text-muted-foreground leading-relaxed whitespace-pre-wrap break-words">
          {descText}
        </p>
      ) : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-border/60 pt-2 text-[11px]">
        <dt className="text-muted-foreground">{t("hubDetailScope")}</dt>
        <dd className="text-foreground break-words">{scopeText}</dd>
        {skill?.projectPath ? (
          <>
            <dt className="text-muted-foreground">{t("hubDetailProject")}</dt>
            <dd className="font-mono text-foreground break-all">{skill.projectPath}</dd>
          </>
        ) : null}
        {repoText ? (
          <>
            <dt className="text-muted-foreground">{t("hubDetailRepo")}</dt>
            <dd className="font-mono text-foreground break-all">{repoText}</dd>
          </>
        ) : null}
        {diskPath ? (
          <>
            <dt className="text-muted-foreground">{t("hubDetailPath")}</dt>
            <dd className="font-mono text-foreground break-all">{diskPath}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">{t("hubDetailEnabledApps")}</dt>
        <dd className="text-foreground">
          {enabledAppLabels.length ? enabledAppLabels.join(" · ") : t("hubDetailNone")}
        </dd>
      </dl>
    </div>
  );
}

export default function SkillsSettingsPanel({ t, locale = "zh", hiddenTools = [], onOpenSettings }) {
  const [apps, setApps] = useState([]);
  const [skills, setSkills] = useState([]);
  const [scopedSkills, setScopedSkills] = useState([]);
  const [projects, setProjects] = useState([]);
  const [unmanaged, setUnmanaged] = useState([]);
  const [peers, setPeers] = useState([]);
  const [device, setDevice] = useState("local");
  const [peerMode, setPeerMode] = useState("manifest");
  const [readOnly, setReadOnly] = useState(false);
  const [syncMethod, setSyncMethod] = useState("copy");
  const [activeTab, setActiveTab] = useState("installed");
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [scopeFilter, setScopeFilter] = useState("all");
  const [projectFilter, setProjectFilter] = useState("all");
  const [expandedProjects, setExpandedProjects] = useState(null); // null => auto expand <= 3 projects
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [dismissedUnmanaged, setDismissedUnmanaged] = useState(false);
  const [unmanagedModal, setUnmanagedModal] = useState(null); // null | Set<string>
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [error, setError] = useState(null);
  const [editor, setEditor] = useState(null); // null | { mode: 'add'|'edit'|'importPath', form }

  const applyPayload = useCallback((payload) => {
    setApps(payload.apps || []);
    setSkills(payload.skills || []);
    setScopedSkills(payload.scopedSkills || []);
    if (Array.isArray(payload.projects)) setProjects(payload.projects);
    else if (payload.skills && !payload.projects) setProjects([]);
    setUnmanaged(payload.unmanaged || []);
    if (payload.syncMethod) setSyncMethod(payload.syncMethod);
    setReadOnly(payload.readOnly === true);
  }, []);

  const reload = useCallback(async () => {
    const peerPayload = await fetchHubPeers().catch(() => ({ peers: [] }));
    const peerList = peerPayload.peers || [];
    setPeers(peerList);

    if (device !== "local") {
      const peerMeta = peerList.find((p) => p.device === device);
      const effectiveMode =
        peerMode === "manifest" && peerMeta && !peerMeta.hasManifest && peerMeta.hasLive
          ? "live"
          : peerMode;
      if (effectiveMode !== peerMode) setPeerMode(effectiveMode);
      if (peerMeta && effectiveMode === "manifest" && !peerMeta.hasManifest) {
        applyPayload({ apps: [], skills: [], scopedSkills: [], projects: [], unmanaged: [], readOnly: true });
        return null;
      }
      if (peerMeta && effectiveMode === "live" && !peerMeta.hasLive) {
        applyPayload({ apps: [], skills: [], scopedSkills: [], projects: [], unmanaged: [], readOnly: true });
        return null;
      }
      const payload = await fetchSkillsHub({ device, mode: effectiveMode });
      applyPayload({
        ...payload,
        readOnly: effectiveMode === "manifest" || payload.readOnly === true,
      });
      return payload;
    }

    const payload = await fetchSkillsHub({ device: "local" });
    applyPayload({ ...payload, readOnly: payload.readOnly === true });
    return payload;
  }, [applyPayload, device, peerMode]);

  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const skillsQuery = useQuery({
    queryKey: ["skills", device, peerMode],
    queryFn: () => reloadRef.current(),
  });
  useEffect(() => {
    setSelectedIds(new Set());
  }, [device, peerMode]);
  useEffect(() => {
    if (skillsQuery.error) setError(skillsQuery.error.message || String(skillsQuery.error));
  }, [skillsQuery.error]);

  const visibilityDevice = device === "local" ? "local" : device;

  const visibleApps = useMemo(
    () => (apps || []).filter((a) => a?.id && !isToolHidden(hiddenTools, visibilityDevice, a.id)),
    [apps, hiddenTools, visibilityDevice]
  );

  const globalRows = useMemo(
    () => (skills || []).map((s) => ({ ...s, scope: "global", readOnly: false })),
    [skills]
  );

  const projectRows = useMemo(
    () =>
      (scopedSkills || [])
        .filter((s) => s.scope === "project" && !s.readOnly)
        .filter((s) => !(s.appId && isToolHidden(hiddenTools, visibilityDevice, s.appId))),
    [scopedSkills, hiddenTools, visibilityDevice]
  );

  const extraScopedRows = useMemo(
    () =>
      (scopedSkills || [])
        .filter((s) => !(s.scope === "project" && !s.readOnly) && s.scope !== "builtin")
        .filter((s) => !(s.appId && isToolHidden(hiddenTools, visibilityDevice, s.appId))),
    [scopedSkills, hiddenTools, visibilityDevice]
  );

  const matchesSkillFilters = useCallback(
    (s) => {
      const q = query.trim().toLowerCase();
      const enabledAny = visibleApps.some((a) => s.apps?.[a.id] === true);
      if (sourceFilter === "local" && isRepoSkill(s)) return false;
      if (sourceFilter === "repo" && !isRepoSkill(s)) return false;
      if (sourceFilter === "enabled" && !enabledAny) return false;
      if (sourceFilter === "disabled" && enabledAny) return false;
      if (!q) return true;
      const hay = `${s.directory} ${s.name || ""} ${s.description || ""} ${s.descriptionZh || ""} ${s.descriptionEn || ""} ${s.projectName || ""} ${s.projectPath || ""} ${s.parentDirectory || ""} ${s.sourceLabel || ""} ${s.source || ""} ${s.repoOwner || ""}/${s.repoName || ""}`.toLowerCase();
      return hay.includes(q);
    },
    [query, sourceFilter, visibleApps]
  );

  const globalFiltered = useMemo(
    () => globalRows.filter(matchesSkillFilters),
    [globalRows, matchesSkillFilters]
  );

  const groupByProject = useCallback((rows) => {
    const map = new Map();
    for (const s of rows) {
      const pKey = s.projectPath || s.projectName || "__unknown__";
      if (!map.has(pKey)) {
        map.set(pKey, {
          projectPath: pKey,
          projectName: s.projectName || pKey,
          items: [],
        });
      }
      map.get(pKey).items.push(s);
    }
    return [...map.values()].sort((a, b) => a.projectName.localeCompare(b.projectName));
  }, []);

  const allProjectGroups = useMemo(() => groupByProject(projectRows), [projectRows, groupByProject]);

  const visibleProjectGroups = useMemo(() => {
    const matched = projectRows.filter(matchesSkillFilters);
    const grouped = groupByProject(matched);
    if (projectFilter === "all") return grouped;
    return grouped.filter((g) => g.projectPath === projectFilter);
  }, [projectRows, matchesSkillFilters, groupByProject, projectFilter]);

  const filteredScoped = useMemo(() => {
    if (scopeFilter === "global" || scopeFilter === "project") return [];
    const q = query.trim().toLowerCase();
    return extraScopedRows.filter((s) => {
      if (scopeFilter === "nested" && s.kind !== "nested") return false;
      if (scopeFilter === "plugin" && s.scope !== "plugin" && s.kind !== "command") return false;
      if (sourceFilter === "local" && isRepoSkill(s)) return false;
      if (sourceFilter === "repo" && !isRepoSkill(s)) return false;
      if (!q) return true;
      const hay = `${s.directory} ${s.name || ""} ${s.description || ""} ${s.descriptionZh || ""} ${s.descriptionEn || ""} ${s.projectName || ""} ${s.parentDirectory || ""} ${s.sourceLabel || ""} ${s.source || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [extraScopedRows, query, sourceFilter, scopeFilter]);

  const effectiveExpandedProjects = useMemo(() => {
    if (expandedProjects !== null) return expandedProjects;
    const auto = new Set();
    for (const g of visibleProjectGroups.slice(0, 3)) {
      auto.add(g.projectPath);
    }
    return auto;
  }, [expandedProjects, visibleProjectGroups]);

  const toggleProjectGroup = useCallback(
    (projectPath) => {
      setExpandedProjects((prev) => {
        const base = prev !== null ? new Set(prev) : new Set(effectiveExpandedProjects);
        if (base.has(projectPath)) base.delete(projectPath);
        else base.add(projectPath);
        return base;
      });
    },
    [effectiveExpandedProjects]
  );

  const allFilteredSelected =
    !readOnly && globalFiltered.length > 0 && globalFiltered.every((s) => selectedIds.has(s.id));

  const run = async (fn, okKey) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const out = await fn();
      if (out?.skills) applyPayload({ ...out, readOnly: false });
      else await reload();
      if (okKey) setNote(t(okKey));
      return out;
    } catch (e) {
      setError(e?.message || String(e));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const toggleApp = async (skill, appId, checked) => {
    if (readOnly) return;
    const next = { ...skill, apps: { ...skill.apps, [appId]: checked } };
    if (skill.scope === "project") {
      setScopedSkills((prev) => prev.map((s) => (s.id === skill.id ? next : s)));
    } else {
      setSkills((prev) => prev.map((s) => (s.id === skill.id ? next : s)));
    }
    try {
      await run(() => saveSkill(next, { device }), "skillsSaved");
    } catch {
      await reload().catch(() => {});
    }
  };

  const openAdd = (presetScope = "global", presetPath = null, presetName = null) => {
    if (readOnly) return;
    const appsMap = {};
    for (const a of apps) appsMap[a.id] = false;
    const base = emptyForm(projects);
    if (presetScope === "project") {
      base.scope = "project";
      if (presetPath) {
        base.projectPath = presetPath;
        base.projectName = presetName || presetPath;
      }
    }
    setEditor({ mode: "add", form: { ...base, apps: appsMap } });
  };

  const openImportPath = () => {
    if (readOnly) return;
    const appsMap = {};
    for (const a of apps) appsMap[a.id] = false;
    setEditor({ mode: "importPath", form: { ...emptyForm(projects), apps: appsMap } });
  };

  const openEdit = (skill) => {
    if (readOnly) return;
    setEditor({ mode: "edit", form: formFromSkill(skill) });
  };

  const saveEditor = async () => {
    if (!editor) return;
    const form = editor.form;
    if (editor.mode === "importPath") {
      if (!form.sourceDir.trim()) {
        setError(t("skillsSourceDirRequired"));
        return;
      }
      await run(
        () =>
          importSkillFromPath(form.sourceDir.trim(), {
            directory: form.directory.trim() || null,
            apps: form.apps,
            apply: true,
            device,
          }),
        "skillsImported"
      );
      setEditor(null);
      return;
    }
    const directory = form.directory.trim();
    if (!directory) {
      setError(t("skillsDirectoryRequired"));
      return;
    }
    const base = form.baseSkill || {};
    const scope = form.scope === "project" ? "project" : "global";
    const payload = {
      id: base.id || directory,
      directory,
      scope,
      ...(scope === "project" && form.projectPath ? { projectPath: form.projectPath } : {}),
      name: (form.name || directory).trim(),
      description: (form.description || "").trim(),
      ...(base.source ? { source: base.source } : {}),
      ...(base.repoOwner ? { repoOwner: base.repoOwner } : {}),
      ...(base.repoName ? { repoName: base.repoName } : {}),
      ...(base.readmeUrl ? { readmeUrl: base.readmeUrl } : {}),
      apps: form.apps,
      createIfMissing: editor.mode === "add",
    };
    await run(
      () => saveSkill(payload, { createIfMissing: editor.mode === "add", device }),
      "skillsSaved"
    );
    setEditor(null);
  };

  const onDelete = async (skill) => {
    if (!window.confirm(t("skillsDeleteConfirm").replace("{id}", skill.directory))) return;
    await run(
      () =>
        deleteSkill(skill.id, {
          deleteSsot: skill.scope !== "project",
          scope: skill.scope || "global",
          projectPath: skill.projectPath || null,
          directory: skill.directory,
          device,
        }),
      "skillsDeleted"
    );
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(skill.id);
      return next;
    });
  };

  const onBatchDelete = async () => {
    const ids = [...selectedIds];
    if (!ids.length) return;
    if (!window.confirm(t("skillsBatchDeleteConfirm").replace("{n}", String(ids.length)))) return;
    await run(async () => {
      let last = null;
      for (const id of ids) {
        last = await deleteSkill(id, { deleteSsot: true, device });
      }
      return last;
    }, "skillsDeleted");
    setSelectedIds(new Set());
  };

  const onSyncMethod = async (next) => {
    setSyncMethod(next);
    try {
      await run(() => setSkillsSyncMethod(next, { device }), "skillsSyncMethodSaved");
    } catch {
      await reload().catch(() => {});
    }
  };

  const openUnmanagedDialog = () => {
    setUnmanagedModal(new Set(unmanaged.map((u) => u.directory)));
  };

  const importSelectedUnmanaged = async () => {
    const dirs = unmanagedModal ? [...unmanagedModal] : [];
    if (!dirs.length) return;
    await run(() => importSkills(dirs, { device }), "skillsImported");
    setUnmanagedModal(null);
  };

  return (
    <TooltipProvider delayDuration={180}>
    <div className="flex flex-col gap-4 pb-8">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <CardTitle>{t("skillsTitle")}</CardTitle>
              <CardDescription className="mt-1">{t("skillsSubtitle")}</CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span>{t("skillsSyncMethod")}</span>
                <Select
                  value={syncMethod}
                  disabled={busy || readOnly}
                  onValueChange={onSyncMethod}
                >
                  <SelectTrigger className="h-8 w-28 text-xs text-foreground" aria-label={t("skillsSyncMethod")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="copy">copy</SelectItem>
                    <SelectItem value="symlink">symlink</SelectItem>
                    <SelectItem value="auto">auto</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="gap-1.5"
                disabled={busy || readOnly}
                onClick={openImportPath}
              >
                <FolderOpen className="h-3.5 w-3.5" aria-hidden />
                {t("skillsImportPath")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="gap-1.5"
                disabled={busy || readOnly}
                onClick={() => run(() => applySkillsMatrix({ device }), "skillsApplied")}
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                {t("skillsApply")}
              </Button>
              <Button
                type="button"
                size="sm"
                className="gap-1.5"
                disabled={busy || readOnly}
                onClick={() => openAdd(scopeFilter === "project" ? "project" : "global")}
              >
                <Plus className="h-3.5 w-3.5" aria-hidden />
                {t("skillsAdd")}
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent className="flex flex-col gap-3">
          <HubDeviceBar
            t={t}
            device={device}
            mode={peerMode}
            peers={peers}
            busy={busy}
            readOnly={readOnly}
            onOpenSettings={onOpenSettings}
            onDeviceChange={(next) => {
              setDevice(next);
              setProjectFilter("all");
              setExpandedProjects(null);
              setError(null);
              setNote(null);
              if (next !== "local") {
                const peerMeta = peers.find((p) => p.device === next);
                setPeerMode(peerMeta && peerMeta.hasLive ? "live" : "manifest");
              }
            }}
            onModeChange={setPeerMode}
            onSyncManifests={() => run(() => syncConfigManifest(), "hubManifestsSynced")}
            onApplyManifest={() => run(() => applyConfigManifest(device), "hubManifestApplied")}
          />

          <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
            <TabsList>
              <TabsTrigger value="installed">
                {t("skillsTabInstalled")}{" "}
                <span className="ml-1 num text-[11px] opacity-80">
                  {globalRows.length + projectRows.length + extraScopedRows.length}
                </span>
              </TabsTrigger>
              <TabsTrigger value="repos">{t("skillsTabRepos")}</TabsTrigger>
              <TabsTrigger value="skillssh">{t("skillsTabSkillsSh")}</TabsTrigger>
            </TabsList>

            <TabsContent value="installed" className="flex flex-col gap-3">
              <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="relative w-full sm:w-64">
                    <Search
                      className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
                      aria-hidden
                    />
                    <Input
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder={t("skillsSearchPlaceholder")}
                      className="pl-8"
                      aria-label={t("skillsSearchPlaceholder")}
                    />
                  </div>
                  <HubScopeTabs
                    value={scopeFilter}
                    onChange={setScopeFilter}
                    tabs={[
                      { value: "all", label: t("hubScopeAll"), count: globalRows.length + projectRows.length + extraScopedRows.length },
                      { value: "global", label: t("hubScopeGlobal"), count: globalRows.length },
                      { value: "project", label: t("hubScopeProject"), count: projectRows.length },
                      ...(extraScopedRows.some((s) => s.kind === "nested")
                        ? [{ value: "nested", label: t("skillsScopeNested"), count: extraScopedRows.filter((s) => s.kind === "nested").length }]
                        : []),
                      ...(extraScopedRows.some((s) => s.scope === "plugin" || s.kind === "command")
                        ? [{ value: "plugin", label: t("hubScopePlugin"), count: extraScopedRows.filter((s) => s.scope === "plugin" || s.kind === "command").length }]
                        : []),
                    ]}
                  />
                  <Select value={sourceFilter} onValueChange={setSourceFilter}>
                    <SelectTrigger className="h-8 w-36 text-xs" aria-label={t("skillsFilterAll")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">{t("skillsFilterAll")}</SelectItem>
                      <SelectItem value="local">{t("skillsFilterLocal")}</SelectItem>
                      <SelectItem value="repo">{t("skillsFilterRepo")}</SelectItem>
                      <SelectItem value="enabled">{t("skillsFilterEnabled")}</SelectItem>
                      <SelectItem value="disabled">{t("skillsFilterDisabled")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {!readOnly && selectedIds.size > 0 ? (
                  <div className="flex items-center gap-2">
                    <span className="t-caption num">
                      {t("skillsBatchSelected").replace("{n}", String(selectedIds.size))}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="destructive"
                      disabled={busy}
                      onClick={onBatchDelete}
                    >
                      {t("skillsBatchDelete")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setSelectedIds(new Set())}
                    >
                      {t("skillsClearSelection")}
                    </Button>
                  </div>
                ) : null}
              </div>

              {!readOnly && unmanaged.length > 0 && !dismissedUnmanaged ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-secondary/50 px-3.5 py-2 text-xs">
                  <div className="flex items-center gap-2 text-foreground/90">
                    <span
                      className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-muted-foreground/50 text-[10px] font-semibold text-muted-foreground"
                      aria-hidden
                    >
                      i
                    </span>
                    <span>{t("skillsUnmanagedHint").replace("{n}", String(unmanaged.length))}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2.5 text-xs font-medium text-foreground"
                      disabled={busy}
                      onClick={openUnmanagedDialog}
                    >
                      {t("skillsUnmanagedViewImport")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs text-muted-foreground"
                      onClick={() => setDismissedUnmanaged(true)}
                    >
                      {t("skillsUnmanagedDismiss")}
                    </Button>
                  </div>
                </div>
              ) : null}

              {(() => {
                const renderSkillsMatrix = (rows, { selectable = false, emptyLabel = t("skillsEmpty"), hideTopBorder = false } = {}) => {
                  const colCounts = {};
                  for (const a of visibleApps) colCounts[a.id] = 0;
                  for (const skill of rows) {
                    for (const a of visibleApps) {
                      if (skill.apps?.[a.id] === true) colCounts[a.id] += 1;
                    }
                  }
                  const showCheckCol = selectable && !readOnly;
                  return (
                    <div
                      className={cn(
                        "max-w-full overflow-auto thin-scroll bg-card",
                        hideTopBorder ? "border-t border-border/70" : "rounded-lg border border-border"
                      )}
                      role="region"
                      aria-label={t("skillsMatrixLabel")}
                      tabIndex={0}
                    >
                      <table className="w-full caption-bottom border-separate border-spacing-0 text-sm">
                        <thead className="sticky top-0 z-[2]">
                          <tr className="border-b border-border bg-secondary/95 backdrop-blur-sm">
                            {showCheckCol ? (
                              <th scope="col" className="sticky left-0 z-[3] w-10 bg-secondary/95 pl-3.5 pr-1 py-2 text-left">
                                <input
                                  type="checkbox"
                                  className="h-4 w-4 rounded border-border accent-primary"
                                  checked={allFilteredSelected}
                                  onChange={(e) => {
                                    if (e.target.checked) {
                                      setSelectedIds(new Set(globalFiltered.map((s) => s.id)));
                                    } else {
                                      setSelectedIds(new Set());
                                    }
                                  }}
                                  aria-label={t("selectAll")}
                                />
                              </th>
                            ) : null}
                            <th
                              scope="col"
                              className={cn(
                                "sticky z-[3] min-w-[16rem] bg-secondary/95 px-3 py-2 text-left text-xs font-medium text-muted-foreground",
                                showCheckCol ? "left-10" : "left-0"
                              )}
                            >
                              {t("skillsColSkill")}
                            </th>
                            {visibleApps.map((a) => (
                              <th
                                key={a.id}
                                scope="col"
                                className="min-w-[4.25rem] px-2.5 py-2 text-center text-xs font-medium text-muted-foreground"
                                title={a.skillsDir || a.label}
                              >
                                <div className="inline-flex flex-col items-center justify-center gap-1">
                                  <span className={cn("inline-flex items-center justify-center", !a.present && "opacity-55")}>
                                    <ProviderMark tool={a.id} label={a.label} size={15} title={a.label} />
                                  </span>
                                  <span className="num text-[11px] font-medium leading-none text-muted-foreground">
                                    {colCounts[a.id] ?? 0}
                                  </span>
                                </div>
                              </th>
                            ))}
                            <th
                              scope="col"
                              className="min-w-[5.5rem] px-3 py-2 text-right text-xs font-medium text-muted-foreground"
                            >
                              {t("skillsColActions")}
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {rows.length === 0 ? (
                            <tr>
                              <td
                                colSpan={(showCheckCol ? 3 : 2) + visibleApps.length}
                                className="p-4 text-xs text-muted-foreground"
                              >
                                {emptyLabel}
                              </td>
                            </tr>
                          ) : (
                            rows.map((skill) => {
                              const enabledAny = visibleApps.some((a) => skill.apps?.[a.id] === true);
                              const srcText = sourceLabel(skill, t);
                              const checked = showCheckCol && selectedIds.has(skill.id);
                              return (
                                <tr
                                  key={skill.id}
                                  className="border-b border-border/70 transition-colors hover:bg-secondary/35"
                                >
                                  {showCheckCol ? (
                                    <td className="sticky left-0 z-[1] w-10 bg-card pl-3.5 pr-1 py-2.5 align-middle">
                                      <input
                                        type="checkbox"
                                        className="h-4 w-4 rounded border-border accent-primary"
                                        checked={checked}
                                        onChange={(e) => {
                                          setSelectedIds((prev) => {
                                            const next = new Set(prev);
                                            if (e.target.checked) next.add(skill.id);
                                            else next.delete(skill.id);
                                            return next;
                                          });
                                        }}
                                        aria-label={skill.name || skill.directory}
                                      />
                                    </td>
                                  ) : null}
                                  <th
                                    scope="row"
                                    className={cn(
                                      "sticky z-[1] max-w-[24rem] bg-card px-3 py-2.5 text-left font-normal",
                                      "shadow-[1px_0_0_0_hsl(var(--border)/0.7)]",
                                      showCheckCol ? "left-10" : "left-0"
                                    )}
                                  >
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <div tabIndex={0} className="cursor-default rounded outline-none focus-visible:ring-1 focus-visible:ring-ring">
                                          <div className="flex flex-wrap items-center gap-2">
                                            <span className="truncate text-sm font-medium text-foreground">
                                              {skill.name || skill.directory}
                                            </span>
                                            {skill.sharedAgents ? (
                                              <Badge variant="outline">{t("skillsSharedAgents")}</Badge>
                                            ) : null}
                                            {isRepoSkill(skill) ? (
                                              <Badge variant="outline">{srcText}</Badge>
                                            ) : null}
                                            {!enabledAny && !skill.sharedAgents ? (
                                              <Badge variant="outline">{t("skillsStatusDisabled")}</Badge>
                                            ) : null}
                                          </div>
                                          <div className="mt-1 truncate text-xs text-muted-foreground">
                                            {pickSkillDescription(skill, locale) || skill.directory}
                                          </div>
                                        </div>
                                      </TooltipTrigger>
                                      <TooltipContent
                                        side="bottom"
                                        align="start"
                                        sideOffset={6}
                                        className="max-w-sm border border-border bg-popover px-3.5 py-3 text-left text-xs text-popover-foreground shadow-lg"
                                      >
                                        <SkillDetailCard skill={skill} visibleApps={visibleApps} t={t} locale={locale} />
                                      </TooltipContent>
                                    </Tooltip>
                                  </th>
                                  {visibleApps.map((a) => (
                                    <td key={a.id} className="px-2.5 py-2.5 text-center align-middle">
                                      <Switch
                                        checked={skill.apps?.[a.id] === true}
                                        disabled={busy || readOnly || (skill.scope !== "project" && !a.present)}
                                        onCheckedChange={(v) => toggleApp(skill, a.id, v)}
                                        aria-label={`${skill.directory} → ${a.label}`}
                                      />
                                    </td>
                                  ))}
                                  <td className="px-3 py-2.5 text-right align-middle">
                                    {readOnly ? (
                                      <span className="text-xs text-muted-foreground">—</span>
                                    ) : (
                                      <div className="inline-flex items-center justify-end gap-1">
                                        <Button
                                          type="button"
                                          size="icon"
                                          variant="ghost"
                                          className="h-8 w-8"
                                          disabled={busy}
                                          onClick={() => openEdit(skill)}
                                          aria-label={`${t("skillsEdit")} ${skill.directory}`}
                                          title={t("skillsEdit")}
                                        >
                                          <Pencil className="h-3.5 w-3.5" aria-hidden />
                                        </Button>
                                        <Button
                                          type="button"
                                          size="icon"
                                          variant="ghost"
                                          className="h-8 w-8 text-destructive hover:text-destructive"
                                          disabled={busy}
                                          onClick={() => onDelete(skill)}
                                          aria-label={`${t("skillsDelete")} ${skill.directory}`}
                                          title={t("skillsDelete")}
                                        >
                                          <Trash2 className="h-3.5 w-3.5" aria-hidden />
                                        </Button>
                                      </div>
                                    )}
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

                return (
                  <div className="flex flex-col gap-4">
                    {scopeFilter === "all" || scopeFilter === "global" ? (
                      <HubGlobalSection
                        title={t("hubSectionGlobalSkills")}
                        subtitle={t("hubSectionGlobalSkillsDesc")}
                        count={globalFiltered.length}
                        badgeLabel={t("hubGlobalBadge")}
                        addLabel={t("hubAddGlobal")}
                        onAdd={() => openAdd("global")}
                        readOnly={readOnly}
                        busy={busy}
                      >
                        {renderSkillsMatrix(globalFiltered, {
                          selectable: true,
                          emptyLabel: t("skillsEmpty"),
                          hideTopBorder: true,
                        })}
                      </HubGlobalSection>
                    ) : null}

                    {scopeFilter === "all" || scopeFilter === "project" ? (
                      <HubProjectSection
                        t={t}
                        title={t("hubSectionProjectSkills")}
                        groups={visibleProjectGroups}
                        allGroups={allProjectGroups}
                        totalItems={projectRows.length}
                        projectFilter={projectFilter}
                        onProjectFilterChange={setProjectFilter}
                        expandedProjects={effectiveExpandedProjects}
                        onToggleProject={toggleProjectGroup}
                        onExpandAll={() =>
                          setExpandedProjects(new Set(allProjectGroups.map((g) => g.projectPath)))
                        }
                        onCollapseAll={() => setExpandedProjects(new Set())}
                        forceExpanded={query.trim().length > 0 || projectFilter !== "all"}
                        onAddProject={() => openAdd("project")}
                        onAddToProject={(projPath, projName) =>
                          openAdd("project", projPath, projName)
                        }
                        emptyText={t("hubProjectSkillsEmpty")}
                        addProjectLabel={t("hubAddProject")}
                        readOnly={readOnly}
                        busy={busy}
                        renderGroupContent={(group) =>
                          renderSkillsMatrix(group.items, {
                            selectable: false,
                            emptyLabel: t("skillsEmpty"),
                            hideTopBorder: true,
                          })
                        }
                      />
                    ) : null}

                    {(scopeFilter === "all" || scopeFilter === "nested" || scopeFilter === "plugin") &&
                    filteredScoped.length > 0 ? (
                      <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/20 p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                          <div>
                            <span className="text-sm font-medium text-foreground">{t("skillsScopedTitle")}</span>
                            <p className="t-caption mt-0.5">{t("skillsScopedHint")}</p>
                          </div>
                          <span className="t-caption num">{filteredScoped.length}</span>
                        </div>
                        <div className="max-h-[26rem] overflow-auto thin-scroll divide-y divide-border/70 rounded-md border border-border bg-card">
                          {filteredScoped.map((s) => (
                            <div
                              key={s.id}
                              className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
                            >
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <div tabIndex={0} className="min-w-0 flex-1 cursor-default rounded outline-none focus-visible:ring-1 focus-visible:ring-ring">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="truncate text-sm font-medium text-foreground">
                                        {s.name || s.directory}
                                      </span>
                                      {s.scope === "project" ? (
                                        <Badge variant="default">
                                          {t("hubProjectTag")}: {s.projectName}
                                        </Badge>
                                      ) : s.scope === "plugin" ? (
                                        <Badge variant="secondary">
                                          {t("hubPluginTag")}: {s.sourceLabel || s.appId}
                                        </Badge>
                                      ) : null}
                                      {s.kind === "nested" && s.parentDirectory ? (
                                        <Badge variant="outline">
                                          {t("skillsNestedTag")} · {s.parentDirectory}
                                        </Badge>
                                      ) : null}
                                      {s.appId ? <Badge variant="outline">{s.appId}</Badge> : null}
                                      {s.version ? (
                                        <span className="text-[11px] text-muted-foreground">v{s.version}</span>
                                      ) : null}
                                    </div>
                                    <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                                      {pickSkillDescription(s, locale) || s.directory}
                                    </p>
                                  </div>
                                </TooltipTrigger>
                                <TooltipContent
                                  side="bottom"
                                  align="start"
                                  sideOffset={6}
                                  className="max-w-sm border border-border bg-popover px-3.5 py-3 text-left text-xs text-popover-foreground shadow-lg"
                                >
                                  <SkillDetailCard skill={s} visibleApps={visibleApps} t={t} locale={locale} />
                                </TooltipContent>
                              </Tooltip>
                              {!readOnly && s.sourcePath && s.kind !== "command" && s.kind !== "nested" ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={busy}
                                  onClick={() =>
                                    run(
                                      () =>
                                        importSkillFromPath(s.sourcePath, {
                                          directory: s.nestedId || s.directory,
                                          apps: s.apps || (s.appId ? { [s.appId]: true } : {}),
                                          apply: false,
                                          device,
                                        }),
                                      "skillsImported"
                                    )
                                  }
                                >
                                  {t("hubPromoteGlobal")}
                                </Button>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })()}
            </TabsContent>

            <TabsContent value="repos">
              <div className="rounded-lg border border-border bg-secondary/25 p-5">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">{t("skillsTabRepos")}</span>
                  <Badge variant="secondary">{t("skillsPhase2Title")}</Badge>
                </div>
                <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                  {t("skillsPhase2ReposHint")}
                </p>
              </div>
            </TabsContent>

            <TabsContent value="skillssh">
              <div className="rounded-lg border border-border bg-secondary/25 p-5">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">{t("skillsTabSkillsSh")}</span>
                  <Badge variant="secondary">{t("skillsPhase2Title")}</Badge>
                </div>
                <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                  {t("skillsPhase2SkillsShHint")}
                </p>
              </div>
            </TabsContent>
          </Tabs>

          {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
        </CardContent>
      </Card>

      {/* Unmanaged skills review & selective import dialog */}
      <Dialog open={!!unmanagedModal} onOpenChange={(open) => !open && setUnmanagedModal(null)}>
        <DialogContent className="w-[min(34rem,calc(100vw-2rem))]" closeLabel={t("cancel")}>
          <DialogHeader>
            <DialogTitle>{t("skillsUnmanagedDialogTitle")}</DialogTitle>
            <DialogDescription>{t("skillsUnmanagedDialogHint")}</DialogDescription>
          </DialogHeader>
          <div className="max-h-72 overflow-y-auto thin-scroll rounded-md border border-border divide-y divide-border/70">
            {unmanaged.map((u) => {
              const checked = unmanagedModal?.has(u.directory) === true;
              return (
                <label
                  key={u.directory}
                  className="flex items-start gap-3 px-3 py-2.5 text-sm hover:bg-secondary/35 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 rounded border-border accent-primary"
                    checked={checked}
                    onChange={(e) => {
                      setUnmanagedModal((prev) => {
                        const next = new Set(prev || []);
                        if (e.target.checked) next.add(u.directory);
                        else next.delete(u.directory);
                        return next;
                      });
                    }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{u.name || u.directory}</span>
                      <span className="inline-flex items-center gap-1">
                        {u.apps.map((appId) => (
                          <ProviderMark key={appId} tool={appId} size={13} title={appId} />
                        ))}
                      </span>
                    </div>
                    {pickSkillDescription(u, locale) || u.path ? (
                      <div className="mt-0.5 truncate text-xs text-muted-foreground" title={u.path}>
                        {pickSkillDescription(u, locale) || u.path}
                      </div>
                    ) : null}
                  </div>
                </label>
              );
            })}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setUnmanagedModal(null)}>
              {t("cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy || !unmanagedModal || unmanagedModal.size === 0}
              onClick={importSelectedUnmanaged}
            >
              {t("skillsUnmanagedImportSelected").replace(
                "{n}",
                String(unmanagedModal ? unmanagedModal.size : 0)
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Add / Edit / Import-from-folder dialog */}
      <Dialog open={!!editor} onOpenChange={(open) => !open && setEditor(null)}>
        <DialogContent className="w-[min(32rem,calc(100vw-2rem))]" closeLabel={t("cancel")}>
          <DialogHeader>
            <DialogTitle>
              {editor?.mode === "edit"
                ? t("skillsEditTitle")
                : editor?.mode === "importPath"
                  ? t("skillsImportPathTitle")
                  : t("skillsAddTitle")}
            </DialogTitle>
            <DialogDescription>
              {editor?.mode === "importPath" ? t("skillsImportPathHint") : t("skillsEditorHint")}
            </DialogDescription>
          </DialogHeader>
          {editor ? (
            <div className="flex flex-col gap-3">
              {editor.mode !== "importPath" ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-secondary/40 px-3 py-2 text-xs">
                  <span className="text-muted-foreground">{t("hubScopeLabel")}</span>
                  {editor.mode === "edit" ? (
                    <Badge variant={editor.form.scope === "project" ? "default" : "secondary"}>
                      {editor.form.scope === "project"
                        ? `${t("hubProjectTag")} · ${editor.form.projectName || editor.form.projectPath}`
                        : t("hubGlobalBadge")}
                    </Badge>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <Select
                        value={editor.form.scope}
                        onValueChange={(nextScope) =>
                          setEditor((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  form: {
                                    ...prev.form,
                                    scope: nextScope,
                                    projectPath:
                                      nextScope === "project"
                                        ? prev.form.projectPath || projects[0]?.path || ""
                                        : "",
                                    projectName:
                                      nextScope === "project"
                                        ? prev.form.projectName || projects[0]?.name || ""
                                        : "",
                                  },
                                }
                              : prev
                          )
                        }
                      >
                        <SelectTrigger className="h-8 w-32 text-xs" aria-label={t("hubScopeLabel")}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="global">{t("hubScopeGlobal")}</SelectItem>
                          {projects.length > 0 ? (
                            <SelectItem value="project">{t("hubScopeProject")}</SelectItem>
                          ) : null}
                        </SelectContent>
                      </Select>
                      {editor.form.scope === "project" && projects.length > 0 ? (
                        <Select
                          value={editor.form.projectPath}
                          onValueChange={(nextPath) => {
                            const p = projects.find((x) => x.path === nextPath);
                            setEditor((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    form: {
                                      ...prev.form,
                                      projectPath: nextPath,
                                      projectName: p?.name || "",
                                    },
                                  }
                                : prev
                            );
                          }}
                        >
                          <SelectTrigger className="h-8 w-52 text-xs" aria-label={t("hubFieldProject")}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {projects.map((p) => (
                              <SelectItem key={p.path} value={p.path}>
                                {p.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : null}
              {editor.mode === "importPath" ? (
                <label className="flex flex-col gap-1 text-sm">
                  <span>{t("skillsFieldSourceDir")}</span>
                  <Input
                    value={editor.form.sourceDir}
                    onChange={(e) =>
                      setEditor((prev) =>
                        prev ? { ...prev, form: { ...prev.form, sourceDir: e.target.value } } : prev
                      )
                    }
                    placeholder={t("skillsFieldSourceDirPlaceholder")}
                  />
                </label>
              ) : null}
              <label className="flex flex-col gap-1 text-sm">
                <span>{t("skillsFieldDirectory")}</span>
                <Input
                  value={editor.form.directory}
                  disabled={editor.mode === "edit"}
                  onChange={(e) =>
                    setEditor((prev) =>
                      prev ? { ...prev, form: { ...prev.form, directory: e.target.value } } : prev
                    )
                  }
                  placeholder={editor.mode === "importPath" ? t("skillsFieldDirectoryOptional") : undefined}
                />
              </label>
              {editor.mode !== "importPath" ? (
                <>
                  <label className="flex flex-col gap-1 text-sm">
                    <span>{t("skillsFieldName")}</span>
                    <Input
                      value={editor.form.name}
                      onChange={(e) =>
                        setEditor((prev) =>
                          prev ? { ...prev, form: { ...prev.form, name: e.target.value } } : prev
                        )
                      }
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span>{t("skillsFieldDescription")}</span>
                    <Input
                      value={editor.form.description}
                      onChange={(e) =>
                        setEditor((prev) =>
                          prev
                            ? { ...prev, form: { ...prev.form, description: e.target.value } }
                            : prev
                        )
                      }
                    />
                  </label>
                </>
              ) : null}
              <fieldset className="flex flex-col gap-2">
                <legend className="text-sm font-medium">{t("skillsFieldApps")}</legend>
                <div className="grid gap-2 sm:grid-cols-2">
                  {visibleApps.map((a) => (
                    <label
                      key={a.id}
                      className="flex items-center justify-between gap-2 rounded-md border border-border/70 px-2 py-1.5 text-sm"
                    >
                      <span className={cn("inline-flex items-center gap-1.5", !a.present && "text-muted-foreground")}>
                        <ProviderMark tool={a.id} label={a.label} size={14} />
                        {a.label}
                      </span>
                      <Switch
                        checked={editor.form.apps?.[a.id] === true}
                        disabled={editor.form.scope !== "project" && !a.present}
                        onCheckedChange={(v) =>
                          setEditor((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  form: {
                                    ...prev.form,
                                    apps: { ...prev.form.apps, [a.id]: v },
                                  },
                                }
                              : prev
                          )
                        }
                      />
                    </label>
                  ))}
                </div>
              </fieldset>
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditor(null)}>
              {t("cancel")}
            </Button>
            <Button type="button" size="sm" disabled={busy} onClick={saveEditor}>
              {t("save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </TooltipProvider>
  );
}
