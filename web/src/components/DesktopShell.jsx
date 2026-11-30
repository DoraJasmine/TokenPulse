import React from "react";
import {
  Activity,
  Gauge,
  LayoutDashboard,
  RefreshCw,
  Server,
  Settings2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const ITEMS = [
  { id: "home", labelKey: "navHome", icon: Activity },
  { id: "usage", labelKey: "navUsage", icon: LayoutDashboard },
  { id: "quota", labelKey: "navQuota", icon: Gauge },
];

export default function DesktopShell({ t, page, goPage, goSettings, onRefresh, refreshing, refreshFlash }) {
  const active = page === "settings" ? "settings" : page;
  return (
    <header className="flex h-12 shrink-0 items-center gap-1 border-b border-border/70 bg-background px-3">
      <nav className="flex min-w-0 items-center gap-1" aria-label="DoraMonitor">
        {ITEMS.map(({ id, labelKey, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => goPage(id)}
            aria-current={active === id ? "page" : undefined}
            className={cn(
              "flex h-8 items-center gap-2 rounded-md px-3 text-sm font-medium transition-colors",
              active === id ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground"
            )}
          >
            <Icon className="h-4 w-4" aria-hidden />
            {t(labelKey)}
          </button>
        ))}
        <button
          type="button"
          onClick={() => goSettings("general")}
          aria-current={active === "settings" ? "page" : undefined}
          className={cn(
            "flex h-8 items-center gap-2 rounded-md px-3 text-sm font-medium transition-colors",
            active === "settings" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground"
          )}
        >
          <Settings2 className="h-4 w-4" aria-hidden />
          {t("settingsTitle")}
        </button>
      </nav>

      <div className="ml-auto flex shrink-0 items-center gap-1">
        {page === "home" || page === "usage" ? (
          <Button variant="ghost" size="sm" className="h-8 gap-2 px-2.5 text-muted-foreground" onClick={onRefresh} disabled={refreshing}>
            <RefreshCw className={cn("h-4 w-4", refreshing && "icon-spin")} aria-hidden />
            <span className="hidden sm:inline">{refreshing ? t("refreshing") : refreshFlash ? t("refreshed") : t("refresh")}</span>
          </Button>
        ) : null}
        <button
          type="button"
          onClick={() => goSettings("about")}
          className="flex h-8 items-center gap-2 rounded-md px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          title={t("connectionHint")}
        >
          <span className="h-1.5 w-1.5 rounded-full bg-success" aria-hidden />
          <Server className="h-4 w-4" aria-hidden />
          <span className="hidden md:inline">{t("connectionTitle")}</span>
        </button>
      </div>
    </header>
  );
}
