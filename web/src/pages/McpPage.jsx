import React from "react";
import McpSettingsPanel from "@/pages/McpSettingsPanel";

/** Top-level MCP hub page (local matrix; peer channels added in later commits). */
export default function McpPage({ t, locale, settings, onOpenSettings }) {
  return (
    <McpSettingsPanel
      t={t}
      locale={locale}
      settings={settings}
      hiddenTools={settings?.dashboard?.hiddenTools || []}
      onOpenSettings={onOpenSettings}
    />
  );
}
