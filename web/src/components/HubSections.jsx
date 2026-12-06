import React from "react";
import { ChevronDown, ChevronRight, Folder, Globe, Plus } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";

/**
 * Segmented scope switcher for MCP & Skills hubs (All / Global / Project / Extra).
 */
export function HubScopeTabs({ value, onChange, tabs }) {
  return (
    <div
      className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-secondary/50 p-1"
      role="tablist"
    >
      {tabs.map((tab) => {
        const active = value === tab.value;
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(tab.value)}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors",
              active
                ? "bg-background font-medium text-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <span>{tab.label}</span>
            {typeof tab.count === "number" ? (
              <span
                className={cn(
                  "num rounded px-1.5 py-0.2 text-[11px]",
                  active ? "bg-secondary text-foreground" : "text-muted-foreground"
                )}
              >
                {tab.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Dedicated Global configuration section card wrapping the global matrix.
 */
export function HubGlobalSection({
  title,
  subtitle,
  count,
  badgeLabel,
  addLabel,
  onAdd,
  readOnly,
  busy,
  headerExtra,
  children,
}) {
  return (
    <section className="flex flex-col overflow-hidden rounded-lg border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-secondary/35 px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Globe className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="text-sm font-medium text-foreground">{title}</span>
          <Badge variant="secondary">{badgeLabel}</Badge>
          <span className="num rounded bg-secondary px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
            {count}
          </span>
          {subtitle ? (
            <span className="hidden text-xs text-muted-foreground md:inline">{subtitle}</span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {headerExtra}
          {!readOnly && onAdd ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2.5 text-xs"
              disabled={busy}
              onClick={onAdd}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
              {addLabel}
            </Button>
          ) : null}
        </div>
      </div>
      {children}
    </section>
  );
}

/**
 * Project-grouped accordion section separating project-level configs cleanly by repository.
 */
export function HubProjectSection({
  t,
  title,
  groups,
  allGroups,
  totalItems,
  projectFilter,
  onProjectFilterChange,
  expandedProjects,
  onToggleProject,
  onExpandAll,
  onCollapseAll,
  forceExpanded,
  onAddProject,
  onAddToProject,
  emptyText,
  addProjectLabel,
  readOnly,
  busy,
  renderGroupContent,
}) {
  return (
    <section className="flex flex-col gap-2.5 rounded-lg border border-border bg-secondary/20 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex flex-wrap items-center gap-2">
          <Folder className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="text-sm font-medium text-foreground">{title}</span>
          <Badge variant="default">{t("hubProjectTag")}</Badge>
          <span className="num text-xs text-muted-foreground">
            {t("hubProjectsSummary")
              .replace("{p}", String(allGroups.length))
              .replace("{n}", String(totalItems))}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {allGroups.length > 1 ? (
            <Select value={projectFilter} onValueChange={onProjectFilterChange}>
              <SelectTrigger className="h-7 w-48 text-xs" aria-label={t("hubAllProjects")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">
                  {t("hubAllProjects")} ({allGroups.length})
                </SelectItem>
                {allGroups.map((g) => (
                  <SelectItem key={g.projectPath} value={g.projectPath}>
                    {g.projectName} ({g.items.length})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          {groups.length > 1 && !forceExpanded ? (
            <div className="inline-flex items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs text-muted-foreground"
                onClick={onExpandAll}
              >
                {t("hubExpandAll")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs text-muted-foreground"
                onClick={onCollapseAll}
              >
                {t("hubCollapseAll")}
              </Button>
            </div>
          ) : null}
          {!readOnly && onAddProject ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2.5 text-xs"
              disabled={busy}
              onClick={onAddProject}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
              {addProjectLabel || t("hubAddProject")}
            </Button>
          ) : null}
        </div>
      </div>

      {groups.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-2.5 rounded-md border border-dashed border-border bg-card/70 px-4 py-6 text-center">
          <p className="text-xs text-muted-foreground">{emptyText}</p>
          {!readOnly && onAddProject ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="gap-1.5"
              disabled={busy}
              onClick={onAddProject}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
              {addProjectLabel || t("hubAddProject")}
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {groups.map((group) => {
            const isOpen = forceExpanded || expandedProjects.has(group.projectPath);
            return (
              <div
                key={group.projectPath}
                className="overflow-hidden rounded-md border border-border bg-card"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 bg-secondary/30 px-3.5 py-2">
                  <button
                    type="button"
                    onClick={() => onToggleProject(group.projectPath)}
                    aria-expanded={isOpen}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:opacity-85"
                  >
                    {isOpen ? (
                      <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    ) : (
                      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                    <Folder className="h-3.5 w-3.5 shrink-0 text-primary/80" aria-hidden />
                    <span className="truncate text-sm font-medium text-foreground">
                      {group.projectName}
                    </span>
                    <span
                      className="hidden truncate font-mono text-xs text-muted-foreground sm:inline"
                      title={group.projectPath}
                    >
                      {group.projectPath}
                    </span>
                    <span className="num shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[11px] text-muted-foreground">
                      {group.items.length}
                    </span>
                  </button>
                  {!readOnly && onAddToProject ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 shrink-0 gap-1 px-2 text-xs"
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation();
                        onAddToProject(group.projectPath, group.projectName);
                      }}
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden />
                      {t("hubAddToProject")}
                    </Button>
                  ) : null}
                </div>
                {isOpen ? renderGroupContent(group) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
