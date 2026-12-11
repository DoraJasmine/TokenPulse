import { useEffect, useMemo, useState } from "react";
import type { ExtensionsInventory } from "../types";
import { fetchExtensions } from "../lib/api";
import { SegmentedTabs } from "../components/SegmentedControl";
import { ProviderMark } from "../components/ProviderMark";
import { IconRefresh, IconSearch } from "../components/Icons";

type ExtTab = "mcp" | "skills";

const EXT_TABS: { value: ExtTab; label: string }[] = [
  { value: "mcp", label: "MCP 服务器" },
  { value: "skills", label: "Skills 技能" },
];

interface ExtensionsPageProps {
  initialSection?: ExtTab;
  onSectionChange?: (section: ExtTab) => void;
}

export function ExtensionsPage({ initialSection = "mcp", onSectionChange }: ExtensionsPageProps) {
  const [tab, setTabState] = useState<ExtTab>(initialSection);

  useEffect(() => {
    setTabState(initialSection);
  }, [initialSection]);

  const setTab = (next: ExtTab) => {
    setTabState(next);
    onSectionChange?.(next);
  };
  const [search, setSearch] = useState("");
  const [data, setData] = useState<ExtensionsInventory | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    setError(null);
    fetchExtensions()
      .then((res) => {
        setData(res);
        setLoading(false);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "扫描本地扩展失败");
        setLoading(false);
      });
  };

  useEffect(() => {
    load();
  }, []);

  const q = search.trim().toLowerCase();
  const filteredMcp = useMemo(() => {
    const list = data?.mcpServers ?? [];
    if (!q) return list;
    return list.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.toolLabel.toLowerCase().includes(q) ||
        item.target.toLowerCase().includes(q),
    );
  }, [data, q]);

  const filteredSkills = useMemo(() => {
    const list = data?.skills ?? [];
    if (!q) return list;
    return list.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        (item.description ?? "").toLowerCase().includes(q) ||
        item.toolLabel.toLowerCase().includes(q),
    );
  }, [data, q]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs value={tab} onChange={setTab} options={EXT_TABS} />
          <div className="relative">
            <IconSearch
              size={13}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={tab === "mcp" ? "搜索 MCP 名称或命令..." : "搜索 Skill 名称或描述..."}
              className="h-8 w-60 rounded-md border border-border/80 bg-card pl-8 pr-3 text-xs text-foreground outline-none focus:border-primary"
            />
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          <span className="t-caption num">
            {data?.mcpServers.length ?? 0} 个 MCP · {data?.skills.length ?? 0} 个 Skills
          </span>
          <button
            type="button"
            disabled={loading}
            onClick={load}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/80 bg-card px-2.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-45"
          >
            <IconRefresh size={13} className={loading ? "animate-spin" : ""} />
            <span>重新扫描</span>
          </button>
        </div>
      </div>

      {error ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive">
          {error}
        </div>
      ) : null}

      {tab === "mcp" ? (
        <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h2 className="t-label">本机已配置 MCP 服务器（只读脱敏视图）</h2>
              <p className="t-caption">
                自动扫描 Claude Code / Codex / Kimi Code / Cursor / Antigravity 配置文件，环境变量仅展示键名
              </p>
            </div>
            <span className="t-caption num">{filteredMcp.length} 项</span>
          </div>

          {loading && !data ? (
            <div className="space-y-2.5">
              <div className="skeleton h-16 w-full" />
              <div className="skeleton h-16 w-full" />
            </div>
          ) : filteredMcp.length === 0 ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              未发现匹配的本机 MCP 服务器配置
            </div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {filteredMcp.map((srv, idx) => (
                <div
                  key={`${srv.tool}-${srv.name}-${idx}`}
                  className="rounded-lg border border-border/65 bg-background/40 p-3.5 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ProviderMark tool={srv.tool} label={srv.toolLabel} size={16} />
                      <span className="font-semibold text-foreground">{srv.name}</span>
                      <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
                        {srv.transport}
                      </span>
                    </div>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                        srv.disabled
                          ? "bg-muted text-muted-foreground"
                          : "bg-success/15 text-success"
                      }`}
                    >
                      {srv.disabled ? "已禁用" : "已启用"}
                    </span>
                  </div>
                  <div className="mt-2 truncate font-mono text-[11px] text-foreground" title={srv.target}>
                    {srv.target}
                    {srv.args.length > 0 ? ` ${srv.args.join(" ")}` : ""}
                  </div>
                  {srv.envKeys.length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {srv.envKeys.map((k) => (
                        <span
                          key={k}
                          className="rounded bg-secondary/75 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                        >
                          {k}=***
                        </span>
                      ))}
                    </div>
                  ) : null}
                  <div className="mt-2 flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                    <span>{srv.toolLabel}</span>
                    <span className="truncate font-mono" title={srv.sourceFile}>
                      {srv.sourceFile}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : (
        <section className="rounded-lg border border-border/70 bg-card/80 p-4 shadow-card">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h2 className="t-label">本机已安装 Skills 技能</h2>
              <p className="t-caption">
                自动扫描 ~/.agents/skills 及各 AI 工具目录下的 SKILL.md
              </p>
            </div>
            <span className="t-caption num">{filteredSkills.length} 项</span>
          </div>

          {loading && !data ? (
            <div className="space-y-2.5">
              <div className="skeleton h-14 w-full" />
              <div className="skeleton h-14 w-full" />
            </div>
          ) : filteredSkills.length === 0 ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              未发现匹配的本机 Skill
            </div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
              {filteredSkills.map((sk, idx) => (
                <div
                  key={`${sk.tool}-${sk.name}-${idx}`}
                  className="flex flex-col justify-between rounded-lg border border-border/65 bg-background/40 p-3.5 text-xs"
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold text-foreground">{sk.name}</span>
                      <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {sk.toolLabel}
                      </span>
                    </div>
                    <p className="mt-1.5 line-clamp-3 text-[11px] leading-relaxed text-muted-foreground">
                      {sk.description || "无描述"}
                    </p>
                  </div>
                  <div className="mt-2.5 truncate font-mono text-[10px] text-muted-foreground/80" title={sk.path}>
                    {sk.path}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
