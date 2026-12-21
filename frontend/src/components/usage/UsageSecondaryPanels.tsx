import { memo, useState } from "react";
import type { Currency, ToolEventCount, WorkspaceRow } from "../../types";
import { fetchWorkspaceAliases, saveWorkspaceAliases } from "../../lib/api";
import {
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtTokensCompact,
  formatWorkspaceDevices,
  isUnpriced,
  unpricedNote,
} from "../../lib/format";
import { Button } from "../Button";
import { HoverCard } from "../HoverCard";
import { IconCheck, IconClose, IconEdit, IconFolder } from "../Icons";
import { ProviderMark } from "../ProviderMark";

const WS_COLLAPSED_COUNT = 6;

interface UsageSecondaryPanelsProps {
  animate: boolean;
  workspaces: WorkspaceRow[];
  workspacesSel: string[];
  onToggleWorkspace: (wsKey: string) => void;
  deviceLabelMap: Map<string, string>;
  toolEvents?: { total: number; byName: ToolEventCount[] } | null;
  currency: Currency;
  fxRate: number;
  readOnly: boolean;
  onUiSettingsChanged: () => void;
}

export const UsageSecondaryPanels = memo(function UsageSecondaryPanels({
  animate,
  workspaces,
  workspacesSel,
  onToggleWorkspace,
  deviceLabelMap,
  toolEvents,
  currency,
  fxRate,
  readOnly,
  onUiSettingsChanged,
}: UsageSecondaryPanelsProps) {
  const [wsExpanded, setWsExpanded] = useState(false);
  const [editingWsKey, setEditingWsKey] = useState<string | null>(null);
  const [editingWsName, setEditingWsName] = useState("");
  const [savingRename, setSavingRename] = useState(false);
  const [renameError, setRenameError] = useState(false);

  const hasWorkspaces = workspaces.length > 0;
  const hasToolEvents = Boolean(toolEvents && toolEvents.byName.length > 0);
  if (!hasWorkspaces && !hasToolEvents) return null;

  const wsTotalTokens = workspaces.reduce((sum, w) => sum + w.totalTokens, 0) || 1;
  const visibleWorkspaces = wsExpanded
    ? workspaces
    : workspaces.filter(
        (ws, idx) => idx < WS_COLLAPSED_COUNT || workspacesSel.includes(ws.workspaceKey),
      );

  const commitWorkspaceRename = async (wsKey: string) => {
    if (savingRename) return;
    const trimmed = editingWsName.trim();
    setSavingRename(true);
    setRenameError(false);
    try {
      const current = await fetchWorkspaceAliases();
      const next = { ...(current.aliases ?? {}) };
      if (trimmed) next[wsKey] = trimmed;
      else delete next[wsKey];
      await saveWorkspaceAliases(next);
      setEditingWsKey(null);
      onUiSettingsChanged();
    } catch {
      setRenameError(true);
    } finally {
      setSavingRename(false);
    }
  };

  return (
    <div
      className={
        hasWorkspaces && hasToolEvents
          ? "tp-usage-secondary grid grid-cols-1 items-start gap-4"
          : "grid grid-cols-1 items-start gap-4"
      }
    >
      {hasWorkspaces ? (
        <section id="usage-workspaces" className="tp-well min-w-0 p-4 scroll-mt-16">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <IconFolder size={14} className="text-muted-foreground" />
              <h2 className="t-label num">各工作区用量（{workspaces.length}）</h2>
            </div>
            <span className="t-caption num">
              {workspacesSel.length ? `已选 ${workspacesSel.length} 个` : "点击筛选工作区"}
            </span>
          </div>

          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,300px),1fr))] gap-x-6 gap-y-1.5">
            {visibleWorkspaces.map((ws) => {
              const share = ws.totalTokens / wsTotalTokens;
              const active = workspacesSel.includes(ws.workspaceKey);
              const editable = !readOnly && ws.workspaceKey !== "__unknown__";
              const isEditing = editable && editingWsKey === ws.workspaceKey;
              const deviceLabels = formatWorkspaceDevices(ws.devices, deviceLabelMap);
              const displayPath =
                ws.resolvedKey ||
                (ws.workspaceKey &&
                ws.workspaceKey !== "__unknown__" &&
                !ws.workspaceKey.startsWith("peer:")
                  ? ws.workspaceKey
                  : null);
              const name = ws.workspaceName || ws.workspaceKey;

              return (
                <div
                  key={ws.workspaceKey}
                  className={`group/ws grid min-w-0 items-center gap-x-2 gap-y-1.5 rounded-lg px-2 py-1.5 ${
                    readOnly
                      ? "grid-cols-[minmax(0,1fr)_auto_3rem]"
                      : "grid-cols-[minmax(0,1fr)_auto_3rem_24px]"
                  } ${active ? "bg-accent text-accent-foreground" : "hover:bg-secondary/50"}`}
                >
                  {isEditing ? (
                    <div className="col-span-full flex min-w-0 flex-wrap items-center gap-1.5">
                      <input
                        type="text"
                        autoFocus
                        spellCheck={false}
                        autoComplete="off"
                        readOnly={savingRename}
                        value={editingWsName}
                        onChange={(e) => {
                          setEditingWsName(e.target.value);
                          setRenameError(false);
                        }}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === "Enter") void commitWorkspaceRename(ws.workspaceKey);
                          if (!savingRename && e.key === "Escape") setEditingWsKey(null);
                        }}
                        placeholder="输入本机别名（留空恢复默认）"
                        aria-label="工作区别名"
                        className="h-6 min-w-0 flex-1 rounded-lg border border-primary bg-input px-2 text-xs text-foreground"
                      />
                      <button
                        type="button"
                        onClick={() => void commitWorkspaceRename(ws.workspaceKey)}
                        disabled={savingRename}
                        aria-label="保存别名"
                        className="rounded-lg bg-primary p-1.5 text-primary-foreground"
                      >
                        <IconCheck size={12} />
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingWsKey(null)}
                        disabled={savingRename}
                        aria-label="取消编辑"
                        className="rounded-lg p-1.5 text-muted-foreground hover:text-foreground"
                      >
                        <IconClose size={12} />
                      </button>
                      {renameError ? (
                        <span role="alert" className="w-full text-xs text-destructive">
                          工作区别名保存失败，请重试。
                        </span>
                      ) : null}
                    </div>
                  ) : (
                    <>
                      <HoverCard
                        className="col-span-3 grid min-w-0 grid-cols-subgrid"
                        trigger={
                          <button
                            type="button"
                            aria-pressed={active}
                            onClick={() => onToggleWorkspace(ws.workspaceKey)}
                            className="col-span-3 grid h-6 min-w-0 grid-cols-subgrid items-center text-left text-xs"
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="min-w-0 truncate font-medium">{name}</span>
                              {deviceLabels.length ? (
                                <span className="max-w-[40%] shrink-0 truncate rounded bg-secondary px-1.5 text-[10px] text-muted-foreground">
                                  {deviceLabels.join(" / ")}
                                </span>
                              ) : null}
                            </span>
                            <span className="num text-right">
                              {fmtTokensCompact(ws.totalTokens)}
                            </span>
                            <span className="num text-right text-muted-foreground">
                              {fmtPct(share)}
                            </span>
                          </button>
                        }
                        content={
                          <div className="space-y-1.5 break-words">
                            <div className="font-medium">{name}</div>
                            {displayPath ? (
                              <div className="break-all font-mono text-muted-foreground">
                                {displayPath}
                              </div>
                            ) : null}
                            <div className="flex flex-wrap items-center gap-1.5">
                              {deviceLabels.join(" / ")}
                              {ws.tools?.map((id) => (
                                <ProviderMark key={id} tool={id} size={14} />
                              ))}
                            </div>
                            <div className="num">
                              {isUnpriced(ws)
                                ? "未定价"
                                : fmtMoney(ws.costCny, currency, fxRate)}
                              {" · "}
                              {fmtInt(ws.requests)} 请求
                              {!isUnpriced(ws) && (ws.unpricedRequests ?? 0) > 0 ? (
                                <span className="ml-1 text-muted-foreground">
                                  （{unpricedNote(ws.unpricedRequests ?? 0)}）
                                </span>
                              ) : null}
                            </div>
                          </div>
                        }
                      />
                      {editable ? (
                        <button
                          type="button"
                          aria-label={`编辑工作区别名 ${name}`}
                          title="编辑本机别名"
                          disabled={savingRename}
                          onClick={() => {
                            setRenameError(false);
                            setEditingWsKey(ws.workspaceKey);
                            setEditingWsName(ws.workspaceName || "");
                          }}
                          className="flex h-6 w-6 items-center justify-center rounded-[var(--control-inner-radius)] text-muted-foreground opacity-100 transition-opacity hover:text-foreground focus:opacity-100 group-focus-within/ws:opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover/ws:opacity-100"
                        >
                          <IconEdit size={12} />
                        </button>
                      ) : !readOnly ? (
                        <span aria-hidden="true" className="h-6 w-6" />
                      ) : null}
                    </>
                  )}
                  <div
                    aria-hidden="true"
                    className="tp-well-sub col-span-full h-1 overflow-hidden rounded-full"
                  >
                    <div
                      className="tp-bar-scale h-full rounded-full bg-primary/75"
                      style={{ transform: `scaleX(${share})`, transition: animate ? undefined : "none" }}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          {workspaces.length > WS_COLLAPSED_COUNT ? (
            <div className="mt-3 text-center">
              <Button size="sm" className="num" onClick={() => setWsExpanded((e) => !e)}>
                {wsExpanded ? "收起" : `展开全部 (${workspaces.length})`}
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}

      {hasToolEvents && toolEvents ? (
        <section className="tp-well min-w-0 p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h2 className="t-label">高频工具调用分布</h2>
              <p className="t-caption">日志中记录的内置工具/函数调用频次</p>
            </div>
            <span className="t-caption num">共 {fmtInt(toolEvents.total)} 次调用</span>
          </div>
          <div className="grid gap-x-5 gap-y-2.5 sm:grid-cols-2">
            {toolEvents.byName.slice(0, 12).map((ev) => {
              const maxCount = Math.max(1, toolEvents.byName[0]?.count ?? 1);
              return (
                <div key={ev.name} className="space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="truncate font-mono text-foreground">{ev.name}</span>
                    <span className="num shrink-0 text-muted-foreground">
                      {fmtInt(ev.count)}
                    </span>
                  </div>
                  <div className="tp-well-sub h-1 w-full overflow-hidden rounded-full">
                    <div
                      className="tp-bar-scale h-full rounded-full bg-primary/70"
                      style={{ transform: `scaleX(${Math.max(ev.count / maxCount, 0.02)})`, transition: animate ? undefined : "none" }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
});
