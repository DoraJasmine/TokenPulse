import React from "react";
import SkillsSettingsPanel from "@/pages/SkillsSettingsPanel";

/** Top-level Skills hub page (local matrix; peer channels added in later commits). */
export default function SkillsPage({ t, locale, settings, onOpenSettings }) {
  return (
    <SkillsSettingsPanel
      t={t}
      locale={locale}
      settings={settings}
      hiddenTools={settings?.dashboard?.hiddenTools || []}
      onOpenSettings={onOpenSettings}
    />
  );
}
