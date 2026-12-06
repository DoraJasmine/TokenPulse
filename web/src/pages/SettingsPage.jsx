import React, { useEffect, useMemo, useState } from "react";
import { Network, Puzzle, Server, Shield, Tags, Wrench } from "@/components/icons";
import { PricesPage } from "@/pages/PricesPage";
import PrivacySettingsPanel from "@/pages/PrivacySettingsPanel";
import SyncSettingsPage from "@/pages/SyncSettingsPage";
import ToolsSettingsPage from "@/pages/ToolsSettingsPage";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/** Settings sections — hash `#prices` etc. Old /prices /tools /sync redirect here.
 * MCP / Skills are top-level pages; settings only keeps short entry cards. */
export const SETTINGS_SECTIONS = [
  { id: "prices", labelKey: "settingsSectionPrices", icon: Tags },
  { id: "tools", labelKey: "settingsSectionTools", icon: Wrench },
  { id: "sync", labelKey: "settingsSectionSync", icon: Network },
  { id: "privacy", labelKey: "settingsSectionPrivacy", icon: Shield },
  { id: "mcp", labelKey: "settingsSectionMcp", icon: Server },
  { id: "skills", labelKey: "settingsSectionSkills", icon: Puzzle },
];

function sectionFromHash() {
  if (typeof window === "undefined") return "prices";
  const raw = (window.location.hash || "").replace(/^#/, "").trim();
  if (SETTINGS_SECTIONS.some((s) => s.id === raw)) return raw;
  return "prices";
}

/**
 * Unified settings: prices / tools / sync / privacy.
 * MCP / Skills sections are entry cards that navigate to top-level pages.
 */
export function SettingsPage({
  t,
  locale,
  section: sectionProp,
  onSectionChange,
  onPricingSaved,
  onToolsSaved,
  onSyncSaved,
  onSynced,
  onOpenPage,
}) {
  const [section, setSection] = useState(() => sectionProp || sectionFromHash());

  useEffect(() => {
    if (sectionProp && sectionProp !== section) setSection(sectionProp);
  }, [sectionProp, section]);

  useEffect(() => {
    const onHash = () => {
      const next = sectionFromHash();
      setSection(next);
      onSectionChange?.(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [onSectionChange]);

  const select = (id) => {
    setSection(id);
    onSectionChange?.(id);
    if (typeof window !== "undefined") {
      window.history.replaceState({}, "", `/settings#${id}`);
    }
  };

  const meta = useMemo(
    () => SETTINGS_SECTIONS.find((s) => s.id === section) || SETTINGS_SECTIONS[0],
    [section]
  );

  let body = null;
  if (section === "prices") {
    body = <PricesPage t={t} locale={locale} onSaved={onPricingSaved} />;
  } else if (section === "tools") {
    body = <ToolsSettingsPage t={t} onSaved={onToolsSaved} />;
  } else if (section === "sync") {
    body = (
      <SyncSettingsPage t={t} locale={locale} onSaved={onSyncSaved} onSynced={onSynced} />
    );
  } else if (section === "privacy") {
    body = <PrivacySettingsPanel t={t} />;
  } else if (section === "mcp" || section === "skills") {
    const pageId = section;
    const Icon = section === "mcp" ? Server : Puzzle;
    body = (
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2">
            <Icon className="h-4 w-4" aria-hidden />
            {t(section === "mcp" ? "settingsSectionMcp" : "settingsSectionSkills")}
          </CardTitle>
          <CardDescription>
            {t(section === "mcp" ? "settingsMcpMovedHint" : "settingsSkillsMovedHint")}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button
            type="button"
            onClick={() => onOpenPage?.(pageId)}
            className="gap-1.5"
          >
            <Icon className="h-3.5 w-3.5" aria-hidden />
            {t(section === "mcp" ? "settingsOpenMcpPage" : "settingsOpenSkillsPage")}
          </Button>
        </CardContent>
      </Card>
    );
  } else {
    body = (
      <Card>
        <CardHeader className="pb-2">
          <CardTitle>{t(meta.labelKey)}</CardTitle>
          <CardDescription>{t("settingsSectionPlaceholderHint")}</CardDescription>
        </CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          {t("settingsSectionPlaceholderBody")}
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-4 pb-8 lg:flex-row lg:items-start">
      <nav
        className="flex shrink-0 gap-1 overflow-x-auto thin-scroll rounded-lg border border-border bg-secondary/40 p-1 lg:sticky lg:top-3 lg:w-52 lg:flex-col"
        aria-label={t("settingsNavLabel")}
      >
        {SETTINGS_SECTIONS.map((s) => {
          const Icon = s.icon;
          const active = s.id === section;
          return (
            <Button
              key={s.id}
              size="sm"
              variant={active ? "default" : "ghost"}
              className={cn("justify-start gap-1.5", !active && "text-muted-foreground")}
              onClick={() => select(s.id)}
              aria-current={active ? "page" : undefined}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
              {t(s.labelKey)}
            </Button>
          );
        })}
      </nav>

      <div className="min-w-0 flex-1">{body}</div>
    </div>
  );
}
