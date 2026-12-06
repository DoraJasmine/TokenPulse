import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  applySkillsMatrix,
  deleteSkill,
  fetchSkillsHub,
  importSkills,
  saveSkill,
} from "@/lib/backend";
import { cn } from "@/lib/utils";

/**
 * Skills enable matrix — same interaction model as MCP; unmanaged banner for
 * skills found in app dirs but not yet in the DoraMonitor SSOT.
 */
export default function SkillsSettingsPanel({ t }) {
  const [apps, setApps] = useState([]);
  const [skills, setSkills] = useState([]);
  const [unmanaged, setUnmanaged] = useState([]);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [error, setError] = useState(null);

  const applyPayload = useCallback((payload) => {
    setApps(payload.apps || []);
    setSkills(payload.skills || []);
    setUnmanaged(payload.unmanaged || []);
  }, []);

  const reload = useCallback(async () => {
    const payload = await fetchSkillsHub();
    applyPayload(payload);
    return payload;
  }, [applyPayload]);

  useEffect(() => {
    let alive = true;
    reload().catch((e) => {
      if (alive) setError(e?.message || String(e));
    });
    return () => {
      alive = false;
    };
  }, [reload]);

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
    const next = { ...skill, apps: { ...skill.apps, [appId]: checked } };
    setSkills((prev) => prev.map((s) => (s.id === skill.id ? next : s)));
    try {
      await run(() => saveSkill(next), "skillsSaved");
    } catch {
      await reload().catch(() => {});
    }
  };

  const onDelete = async (skill) => {
    if (!window.confirm(t("skillsDeleteConfirm").replace("{id}", skill.directory))) return;
    await run(() => deleteSkill(skill.id, { deleteSsot: true }), "skillsDeleted");
  };

  return (
    <div className="flex flex-col gap-4">
      {unmanaged.length > 0 ? (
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
              {unmanaged.length > 12 ? (
                <li>… +{unmanaged.length - 12}</li>
              ) : null}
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
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("skillsSearchPlaceholder")}
              className="sm:max-w-xs"
              aria-label={t("skillsSearchPlaceholder")}
            />
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => run(() => applySkillsMatrix(), "skillsApplied")}
              >
                {t("skillsApply")}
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
                  {apps.map((a) => (
                    <th
                      key={a.id}
                      scope="col"
                      className="h-10 min-w-[5.5rem] px-3 text-center text-xs font-medium text-muted-foreground"
                    >
                      <span className={a.present ? "" : "text-muted-foreground/70"} title={a.skillsDir || ""}>
                        {a.label}
                      </span>
                    </th>
                  ))}
                  <th scope="col" className="h-10 min-w-[5rem] px-3 text-left text-xs font-medium text-muted-foreground">
                    {t("skillsColActions")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={2 + apps.length} className="p-3 text-muted-foreground">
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
                      {apps.map((a) => (
                        <td key={a.id} className="p-3 text-center align-middle">
                          <Switch
                            checked={skill.apps?.[a.id] === true}
                            disabled={busy || !a.present}
                            onCheckedChange={(v) => toggleApp(skill, a.id, v)}
                            aria-label={`${skill.directory} → ${a.label}`}
                          />
                        </td>
                      ))}
                      <td className="p-3 align-middle">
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
    </div>
  );
}
