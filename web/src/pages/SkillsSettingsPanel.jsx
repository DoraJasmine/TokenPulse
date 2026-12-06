import React, { useCallback, useEffect, useMemo, useState } from "react";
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
import HubDeviceBar from "@/components/HubDeviceBar";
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

/**
 * Skills enable matrix — CC Switch-style Installed/Repos/skills.sh tabs, compact
 * unmanaged bar with selectable import modal, source pills, per-app icon counts,
 * and full add/edit/import/delete/syncMethod parity with MCP.
 */
export default function SkillsSettingsPanel({ t, hiddenTools = [], onOpenSettings }) {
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

  useEffect(() => {
    let alive = true;
    setSelectedIds(new Set());
    reload().catch((e) => {
      if (alive) setError(e?.message || String(e));
    });
    return () => {
      alive = false;
    };
  }, [reload]);

  const visibleApps = useMemo(() => {
    const visibilityDevice = device === "local" ? "local" : device;
    return (apps || []).filter((a) => a?.id && !isToolHidden(hiddenTools, visibilityDevice, a.id));
  }, [apps, device, hiddenTools]);

  const matrixRows = useMemo(() => {
    const globalRows = (skills || []).map((s) => ({ ...s, scope: "global", readOnly: false }));
    const projectRows = (scopedSkills || []).filter(
      (s) => s.scope === "project" && !s.readOnly
    );
    return [...globalRows, ...projectRows];
  }, [skills, scopedSkills]);

  const enabledCountsByApp = useMemo(() => {
    const counts = {};
    for (const a of visibleApps) counts[a.id] = 0;
    for (const skill of matrixRows) {
      for (const a of visibleApps) {
        if (skill.apps?.[a.id] === true) counts[a.id] += 1;
      }
    }
    return counts;
  }, [matrixRows, visibleApps]);

  const filtered = useMemo(() => {
    if (scopeFilter === "nested" || scopeFilter === "builtin") {
      return [];
    }
    const q = query.trim().toLowerCase();
    return matrixRows.filter((s) => {
      if (scopeFilter === "global" && s.scope !== "global") return false;
      if (scopeFilter === "project" && s.scope !== "project") return false;
      const enabledAny = visibleApps.some((a) => s.apps?.[a.id] === true);
      if (sourceFilter === "local" && isRepoSkill(s)) return false;
      if (sourceFilter === "repo" && !isRepoSkill(s)) return false;
      if (sourceFilter === "enabled" && !enabledAny) return false;
      if (sourceFilter === "disabled" && enabledAny) return false;
      if (!q) return true;
      const hay = `${s.directory} ${s.name || ""} ${s.description || ""} ${s.projectName || ""} ${s.projectPath || ""} ${s.source || ""} ${s.repoOwner || ""}/${s.repoName || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [matrixRows, query, sourceFilter, scopeFilter, visibleApps]);

  const filteredScoped = useMemo(() => {
    if (scopeFilter === "global") return [];
    const q = query.trim().toLowerCase();
    return scopedSkills.filter((s) => {
      if (s.scope === "project" && !s.readOnly) return false;
      if (scopeFilter === "project" && s.scope !== "project") return false;
      if (scopeFilter === "nested" && s.kind !== "nested") return false;
      if (
        scopeFilter === "builtin" &&
        s.scope !== "builtin" &&
        s.scope !== "plugin" &&
        s.kind !== "command"
      ) {
        return false;
      }
      if (sourceFilter === "local" && isRepoSkill(s)) return false;
      if (sourceFilter === "repo" && !isRepoSkill(s)) return false;
      if (!q) return true;
      const hay = `${s.directory} ${s.name || ""} ${s.description || ""} ${s.projectName || ""} ${s.parentDirectory || ""} ${s.sourceLabel || ""} ${s.source || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [scopedSkills, query, sourceFilter, scopeFilter]);

  const globalFiltered = useMemo(
    () => filtered.filter((s) => s.scope !== "project"),
    [filtered]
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

  const openAdd = () => {
    if (readOnly) return;
    const appsMap = {};
    for (const a of apps) appsMap[a.id] = false;
    setEditor({ mode: "add", form: { ...emptyForm(projects), apps: appsMap } });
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
    <div className="flex flex-col gap-4 pb-8">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <CardTitle>{t("skillsTitle")}</CardTitle>
              <CardDescription className="mt-1">{t("skillsSubtitle")}</CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <span>{t("skillsSyncMethod")}</span>
                <select
                  className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                  value={syncMethod}
                  disabled={busy || readOnly}
                  onChange={(e) => onSyncMethod(e.target.value)}
                  aria-label={t("skillsSyncMethod")}
                >
                  <option value="copy">copy</option>
                  <option value="symlink">symlink</option>
                  <option value="auto">auto</option>
                </select>
              </label>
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
                onClick={openAdd}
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
                <span className="ml-1 num text-[11px] opacity-80">{skills.length + scopedSkills.length}</span>
              </TabsTrigger>
              <TabsTrigger value="repos">{t("skillsTabRepos")}</TabsTrigger>
              <TabsTrigger value="skillssh">{t("skillsTabSkillsSh")}</TabsTrigger>
            </TabsList>

            <TabsContent value="installed" className="flex flex-col gap-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="relative w-full sm:w-72">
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
                  <Select value={scopeFilter} onValueChange={setScopeFilter}>
                    <SelectTrigger className="h-9 w-40 text-xs" aria-label={t("hubScopeAll")}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">{t("hubScopeAll")} ({skills.length + scopedSkills.length})</SelectItem>
                      <SelectItem value="global">{t("hubScopeGlobal")} ({skills.length})</SelectItem>
                      <SelectItem value="project">{t("hubScopeProject")} ({scopedSkills.filter((s) => s.scope === "project").length})</SelectItem>
                      <SelectItem value="nested">{t("skillsScopeNested")} ({scopedSkills.filter((s) => s.kind === "nested").length})</SelectItem>
                      <SelectItem value="builtin">{t("hubScopePlugin")} ({scopedSkills.filter((s) => s.scope === "builtin" || s.scope === "plugin" || s.kind === "command").length})</SelectItem>
                    </SelectContent>
                  </Select>
                  <Select value={sourceFilter} onValueChange={setSourceFilter}>
                    <SelectTrigger className="h-9 w-36 text-xs" aria-label={t("skillsFilterAll")}>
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
                  <span className="t-caption num whitespace-nowrap">
                    {t("skillsCountLabel").replace("{n}", String(filtered.length + filteredScoped.length))}
                  </span>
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

              {scopeFilter !== "nested" && scopeFilter !== "builtin" ? (
                <div
                  className="max-w-full overflow-auto thin-scroll rounded-lg border border-border bg-card"
                  role="region"
                  aria-label={t("skillsMatrixLabel")}
                tabIndex={0}
              >
                <table className="w-full caption-bottom border-separate border-spacing-0 text-sm">
                  <thead className="sticky top-0 z-[2]">
                    <tr className="border-b border-border bg-secondary/95 backdrop-blur-sm">
                      {!readOnly ? (
                        <th scope="col" className="sticky left-0 z-[3] w-10 bg-secondary/95 pl-3.5 pr-1 py-2.5 text-left">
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
                          "sticky z-[3] min-w-[16rem] bg-secondary/95 px-3 py-2.5 text-left text-xs font-medium text-muted-foreground",
                          readOnly ? "left-0" : "left-10"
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
                              {enabledCountsByApp[a.id] ?? 0}
                            </span>
                          </div>
                        </th>
                      ))}
                      <th
                        scope="col"
                        className="min-w-[5.5rem] px-3 py-2.5 text-right text-xs font-medium text-muted-foreground"
                      >
                        {t("skillsColActions")}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.length === 0 ? (
                      <tr>
                        <td
                          colSpan={(readOnly ? 2 : 3) + visibleApps.length}
                          className="p-4 text-sm text-muted-foreground"
                        >
                          {t("skillsEmpty")}
                        </td>
                      </tr>
                    ) : (
                      filtered.map((skill) => {
                        const enabledAny = visibleApps.some((a) => skill.apps?.[a.id] === true);
                        const srcText = sourceLabel(skill, t);
                        const checked = selectedIds.has(skill.id);
                        return (
                          <tr
                            key={skill.id}
                            className="border-b border-border/70 transition-colors hover:bg-secondary/35"
                          >
                            {!readOnly ? (
                              <td className="sticky left-0 z-[1] w-10 bg-card pl-3.5 pr-1 py-3 align-middle">
                                <input
                                  type="checkbox"
                                  className="h-4 w-4 rounded border-border accent-primary"
                                  disabled={skill.scope === "project"}
                                  checked={checked}
                                  onChange={(e) => {
                                    if (skill.scope === "project") return;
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
                                "sticky z-[1] max-w-[26rem] bg-card px-3 py-3 text-left font-normal",
                                "shadow-[1px_0_0_0_hsl(var(--border)/0.7)]",
                                readOnly ? "left-0" : "left-10"
                              )}
                            >
                              <div className="flex flex-wrap items-center gap-2">
                                <span
                                  className="truncate text-sm font-medium text-foreground"
                                  title={skill.directory}
                                >
                                  {skill.name || skill.directory}
                                </span>
                                {skill.scope === "project" ? (
                                  <Badge variant="default" title={skill.projectPath || skill.projectName}>
                                    {t("hubProjectTag")} · {skill.projectName}
                                  </Badge>
                                ) : (
                                  <Badge variant="secondary">{t("hubGlobalBadge")}</Badge>
                                )}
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
                              <div
                                className="mt-1 truncate text-xs text-muted-foreground"
                                title={skill.description || skill.directory}
                              >
                                {skill.description || skill.directory}
                              </div>
                            </th>
                            {visibleApps.map((a) => (
                              <td key={a.id} className="px-2.5 py-3 text-center align-middle">
                                <Switch
                                  checked={skill.apps?.[a.id] === true}
                                  disabled={busy || readOnly || (skill.scope !== "project" && !a.present)}
                                  onCheckedChange={(v) => toggleApp(skill, a.id, v)}
                                  aria-label={`${skill.directory} → ${a.label}`}
                                />
                              </td>
                            ))}
                            <td className="px-3 py-3 text-right align-middle">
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
              ) : null}

              {filteredScoped.length > 0 ? (
                <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary/20 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="text-xs font-medium text-foreground">{t("skillsScopedTitle")}</span>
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
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-medium text-foreground" title={s.sourcePath || s.directory}>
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
                            ) : s.scope === "builtin" ? (
                              <Badge variant="secondary">
                                {t("hubBuiltinTag")}: {s.sourceLabel || s.appId}
                              </Badge>
                            ) : null}
                            {s.kind === "nested" && s.parentDirectory ? (
                              <Badge variant="outline">
                                {t("skillsNestedTag")} · {s.parentDirectory}
                              </Badge>
                            ) : null}
                            {s.appId ? <Badge variant="outline">{s.appId}</Badge> : null}
                            {s.version ? <span className="text-[11px] text-muted-foreground">v{s.version}</span> : null}
                          </div>
                          <p
                            className="mt-1 line-clamp-2 text-xs text-muted-foreground"
                            title={s.description || s.sourcePath || s.directory}
                          >
                            {s.description || s.directory}
                          </p>
                        </div>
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
                    {u.description || u.path ? (
                      <div className="mt-0.5 truncate text-xs text-muted-foreground" title={u.path}>
                        {u.description || u.path}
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
                      <select
                        className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                        value={editor.form.scope}
                        onChange={(e) =>
                          setEditor((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  form: {
                                    ...prev.form,
                                    scope: e.target.value,
                                    projectPath:
                                      e.target.value === "project"
                                        ? prev.form.projectPath || projects[0]?.path || ""
                                        : "",
                                    projectName:
                                      e.target.value === "project"
                                        ? prev.form.projectName || projects[0]?.name || ""
                                        : "",
                                  },
                                }
                              : prev
                          )
                        }
                      >
                        <option value="global">{t("hubScopeGlobal")}</option>
                        {projects.length > 0 ? <option value="project">{t("hubScopeProject")}</option> : null}
                      </select>
                      {editor.form.scope === "project" && projects.length > 0 ? (
                        <select
                          className="h-8 max-w-[14rem] rounded-md border border-input bg-background px-2 text-xs"
                          value={editor.form.projectPath}
                          onChange={(e) => {
                            const p = projects.find((x) => x.path === e.target.value);
                            setEditor((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    form: {
                                      ...prev.form,
                                      projectPath: e.target.value,
                                      projectName: p?.name || "",
                                    },
                                  }
                                : prev
                            );
                          }}
                        >
                          {projects.map((p) => (
                            <option key={p.path} value={p.path}>
                              {p.name}
                            </option>
                          ))}
                        </select>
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
  );
}
