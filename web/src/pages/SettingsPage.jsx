import React, { useEffect, useMemo, useState } from "react";
import { RefreshCw, Shield, Tags, Wrench } from "@/components/icons";
import CcSwitchSettingsPage from "@/pages/CcSwitchSettingsPage";
import { PricesPage } from "@/pages/PricesPage";
import SyncSettingsPage from "@/pages/SyncSettingsPage";
import ToolsSettingsPage from "@/pages/ToolsSettingsPage";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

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

function sectionFromHash() {
  if (typeof window === "undefined") return "prices";
  return normalizeSettingsSection(window.location.hash || "");
}

/**
 * Unified settings: prices / tools / sync & privacy / ccswitch.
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
}) {
  const [section, setSection] = useState(() => normalizeSettingsSection(sectionProp) || sectionFromHash());
  const [focusLiveNode, setFocusLiveNode] = useState(() =>
    typeof window !== "undefined" && window.location.hash === "#privacy"
  );

  useEffect(() => {
    if (sectionProp) {
      if (sectionProp === "privacy") setFocusLiveNode(true);
      const next = normalizeSettingsSection(sectionProp);
      if (next !== section) setSection(next);
    }
  }, [sectionProp, section]);

  useEffect(() => {
    const onHash = () => {
      if (window.location.hash === "#privacy") setFocusLiveNode(true);
      const next = sectionFromHash();
      setSection(next);
      onSectionChange?.(next);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [onSectionChange]);

  const select = (id) => {
    const next = normalizeSettingsSection(id);
    setFocusLiveNode(false);
    setSection(next);
    onSectionChange?.(next);
    if (typeof window !== "undefined") {
      window.history.replaceState({}, "", `/settings#${next}`);
    }
  };

  useMemo(() => SETTINGS_SECTIONS.find((s) => s.id === section) || SETTINGS_SECTIONS[0], [section]);

  let body = null;
  if (section === "prices") {
    body = <PricesPage t={t} locale={locale} onSaved={onPricingSaved} />;
  } else if (section === "tools") {
    body = <ToolsSettingsPage t={t} onSaved={onToolsSaved} />;
  } else if (section === "ccswitch") {
    body = <CcSwitchSettingsPage t={t} locale={locale} />;
  } else {
    body = (
      <SyncSettingsPage
        t={t}
        locale={locale}
        onSaved={onSyncSaved}
        onSynced={onSynced}
        focusLiveNode={focusLiveNode}
        onFocusHandled={() => setFocusLiveNode(false)}
      />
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
