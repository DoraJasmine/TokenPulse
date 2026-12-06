import React, { useCallback, useEffect, useMemo, useState } from "react";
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
import { Switch } from "@/components/ui/switch";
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

const emptyForm = () => ({
  directory: "",
  name: "",
  description: "",
  sourceDir: "",
  apps: {},
});

function formFromSkill(skill) {
  return {
    directory: skill.directory || skill.id || "",
    name: skill.name || skill.directory || "",
    description: skill.description || "",
    sourceDir: "",
    apps: { ...(skill.apps || {}) },
  };
}

/**
 * Skills enable matrix — parity with MCP: import / add / edit / delete / syncMethod.
 */
export default function SkillsSettingsPanel({ t, hiddenTools = [] }) {
  const [apps, setApps] = useState([]);
  const [skills, setSkills] = useState([]);
  const [unmanaged, setUnmanaged] = useState([]);
  const [peers, setPeers] = useState([]);
  const [device, setDevice] = useState("local");
  const [peerMode, setPeerMode] = useState("manifest");
  const [readOnly, setReadOnly] = useState(false);
  const [syncMethod, setSyncMethod] = useState("copy");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [error, setError] = useState(null);
  const [editor, setEditor] = useState(null); // null | { mode: 'add'|'edit'|'importPath', form }

  const applyPayload = useCallback((payload) => {
    setApps(payload.apps || []);
    setSkills(payload.skills || []);
    setUnmanaged(payload.unmanaged || []);
    if (payload.syncMethod) setSyncMethod(payload.syncMethod);
    setReadOnly(payload.readOnly === true);
  }, []);

  const reload = useCallback(async () => {
    const [payload, peerPayload] = await Promise.all([
      fetchSkillsHub({
        device,
        mode: device === "local" ? null : peerMode,
      }),
      fetchHubPeers().catch(() => ({ peers: [] })),
    ]);
    applyPayload({
      ...payload,
      readOnly: payload.readOnly === true || device !== "local",
    });
    setPeers(peerPayload.peers || []);
    return payload;
  }, [applyPayload, device, peerMode]);

  useEffect(() => {
    let alive = true;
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

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter((s) => {
      const hay = `${s.directory} ${s.name || ""} ${s.description || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [skills, query]);

  const run = async (fn, okKey) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const out = await fn();
      if (out?.skills) applyPayload(out);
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
    setSkills((prev) => prev.map((s) => (s.id === skill.id ? next : s)));
    try {
      await run(() => saveSkill(next), "skillsSaved");
    } catch {
      await reload().catch(() => {});
    }
  };

  const openAdd = () => {
    if (readOnly) return;
    const appsMap = {};
    for (const a of apps) appsMap[a.id] = false;
    setEditor({ mode: "add", form: { ...emptyForm(), apps: appsMap } });
  };

  const openImportPath = () => {
    if (readOnly) return;
    const appsMap = {};
    for (const a of apps) appsMap[a.id] = false;
    setEditor({ mode: "importPath", form: { ...emptyForm(), apps: appsMap } });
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
    const payload = {
      id: directory,
      directory,
      name: (form.name || directory).trim(),
      description: (form.description || "").trim(),
      apps: form.apps,
      createIfMissing: editor.mode === "add",
    };
    await run(
      () => saveSkill(payload, { createIfMissing: editor.mode === "add" }),
      "skillsSaved"
    );
    setEditor(null);
  };

  const onDelete = async (skill) => {
    if (!window.confirm(t("skillsDeleteConfirm").replace("{id}", skill.directory))) return;
    await run(() => deleteSkill(skill.id, { deleteSsot: true }), "skillsDeleted");
  };

  const onSyncMethod = async (next) => {
    setSyncMethod(next);
    try {
      await run(() => setSkillsSyncMethod(next), "skillsSyncMethodSaved");
    } catch {
      await reload().catch(() => {});
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {!readOnly && unmanaged.length > 0 ? (
        <Card className="border-amber-500/40">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">{t("skillsUnmanagedTitle")}</CardTitle>
            <CardDescription>
              {t("skillsUnmanagedHint").replace("{n}", String(unmanaged.length))}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2">
            <ul className="max-h-28 overflow-y-auto thin-scroll text-xs text-muted-foreground">
              {unmanaged.slice(0, 12).map((u) => (
                <li key={u.directory} className="truncate">
                  {u.name || u.directory}
                  <span className="text-muted-foreground/80"> · {u.apps.join(", ")}</span>
                </li>
              ))}
              {unmanaged.length > 12 ? <li>… +{unmanaged.length - 12}</li> : null}
            </ul>
            <div>
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() => run(() => importSkills(), "skillsImported")}
              >
                {t("skillsImportUnmanaged")}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle>{t("skillsTitle")}</CardTitle>
          <CardDescription>{t("skillsSubtitle")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <HubDeviceBar
            t={t}
            device={device}
            mode={peerMode}
            peers={peers}
            busy={busy}
            readOnly={readOnly}
            onDeviceChange={(next) => {
              setDevice(next);
              setError(null);
              if (next !== "local") setPeerMode("manifest");
            }}
            onModeChange={setPeerMode}
            onSyncManifests={() => run(() => syncConfigManifest(), "hubManifestsSynced")}
            onApplyManifest={() => {
              if (!window.confirm(t("hubApplyManifestConfirm").replace("{device}", device))) return;
              return run(() => applyConfigManifest(device), "hubManifestApplied");
            }}
          />
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("skillsSearchPlaceholder")}
              className="sm:max-w-xs"
              aria-label={t("skillsSearchPlaceholder")}
            />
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
                disabled={busy || readOnly}
                onClick={() => run(() => importSkills(), "skillsImported")}
              >
                {t("skillsImport")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || readOnly}
                onClick={openImportPath}
              >
                {t("skillsImportPath")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy || readOnly}
                onClick={() => run(() => applySkillsMatrix(), "skillsApplied")}
              >
                {t("skillsApply")}
              </Button>
              <Button type="button" size="sm" disabled={busy || readOnly} onClick={openAdd}>
                {t("skillsAdd")}
              </Button>
            </div>
          </div>

          <div
            className="max-w-full overflow-auto thin-scroll rounded-md border border-border"
            role="region"
            aria-label={t("skillsMatrixLabel")}
            tabIndex={0}
          >
            <table className="w-full caption-bottom border-separate border-spacing-0 text-sm">
              <thead className="sticky top-0 z-[2]">
                <tr className="border-b border-border bg-secondary/95 backdrop-blur-sm">
                  <th
                    scope="col"
                    className="sticky left-0 z-[3] h-10 min-w-[10rem] bg-secondary/95 px-3 text-left text-xs font-medium text-muted-foreground"
                  >
                    {t("skillsColSkill")}
                  </th>
                  {visibleApps.map((a) => (
                    <th
                      key={a.id}
                      scope="col"
                      className="h-10 min-w-[5.5rem] px-3 text-center text-xs font-medium text-muted-foreground"
                    >
                      <span
                        className={cn(
                          "inline-flex items-center justify-center gap-1",
                          !a.present && "text-muted-foreground/70"
                        )}
                        title={a.skillsDir || a.label}
                      >
                        <ProviderMark tool={a.id} label={a.label} size={14} />
                        <span className="sr-only sm:not-sr-only sm:inline">{a.label}</span>
                      </span>
                    </th>
                  ))}
                  <th scope="col" className="h-10 min-w-[7rem] px-3 text-left text-xs font-medium text-muted-foreground">
                    {t("skillsColActions")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={2 + visibleApps.length} className="p-3 text-muted-foreground">
                      {t("skillsEmpty")}
                    </td>
                  </tr>
                ) : (
                  filtered.map((skill) => (
                    <tr key={skill.id} className="border-b border-border/70 hover:bg-secondary/40">
                      <th
                        scope="row"
                        className={cn(
                          "sticky left-0 z-[1] bg-card px-3 py-3 text-left font-medium",
                          "shadow-[1px_0_0_0_hsl(var(--border)/0.7)]"
                        )}
                      >
                        <div className="truncate" title={skill.directory}>
                          {skill.name || skill.directory}
                        </div>
                        <div className="truncate text-[11px] font-normal text-muted-foreground">
                          {skill.description || skill.directory}
                        </div>
                      </th>
                      {visibleApps.map((a) => (
                        <td key={a.id} className="p-3 text-center align-middle">
                          <Switch
                            checked={skill.apps?.[a.id] === true}
                            disabled={busy || readOnly || !a.present}
                            onCheckedChange={(v) => toggleApp(skill, a.id, v)}
                            aria-label={`${skill.directory} → ${a.label}`}
                          />
                        </td>
                      ))}
                      <td className="p-3 align-middle">
                        {readOnly ? (
                          <span className="text-xs text-muted-foreground">—</span>
                        ) : (
                          <div className="flex flex-wrap gap-1">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => openEdit(skill)}
                            >
                              {t("skillsEdit")}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="text-destructive"
                              disabled={busy}
                              onClick={() => onDelete(skill)}
                            >
                              {t("skillsDelete")}
                            </Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
          {error ? <p className="text-xs text-destructive">{error}</p> : null}
        </CardContent>
      </Card>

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
                        disabled={!a.present}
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
