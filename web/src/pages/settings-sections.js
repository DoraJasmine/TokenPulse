import { RefreshCw, Shield, Tags, Wrench } from "@/components/icons";

/** Settings sections — hash `#prices` / `#tools` / `#sync` / `#ccswitch`. Legacy `#privacy` redirects into `#sync`. */
export const SETTINGS_SECTIONS = [
  { id: "prices", labelKey: "settingsSectionPrices", icon: Tags },
  { id: "tools", labelKey: "settingsSectionTools", icon: Wrench },
  { id: "sync", labelKey: "settingsSectionSync", icon: Shield },
  { id: "ccswitch", labelKey: "settingsSectionCcSwitch", icon: RefreshCw },
];

export function normalizeSettingsSection(raw) {
  const id = String(raw || "").replace(/^#/, "").trim();
  if (id === "privacy") return "sync";
  if (SETTINGS_SECTIONS.some((s) => s.id === id)) return id;
  return "prices";
}
