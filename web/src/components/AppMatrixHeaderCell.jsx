import { cn } from "@/lib/utils";
import { ProviderMark } from "@/components/usage/ProviderMark";

/**
 * MCP / Skills 矩阵共用的应用列表头：图标 + 应用名 + 启用数量。
 * 之前只有图标，必须悬停才知道是哪一列。
 */
export function AppMatrixHeaderCell({ app, count, title }) {
  return (
    <th
      scope="col"
      className="min-w-[5.5rem] px-2.5 py-2 text-center text-xs font-medium text-muted-foreground"
      title={title || app.label}
    >
      <div className="inline-flex flex-col items-center justify-center gap-1">
        <span className={cn("inline-flex items-center justify-center", !app.present && "opacity-55")}>
          <ProviderMark tool={app.id} label={app.label} size={15} title={app.label} />
        </span>
        <span className="t-micro whitespace-nowrap leading-none">{app.label}</span>
        <span className="num t-caption font-medium leading-none">{count ?? 0}</span>
      </div>
    </th>
  );
}
