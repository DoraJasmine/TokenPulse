import { cn } from "@/lib/utils";

/** 统一的空状态：一句话说明 + 可选的下一步操作，避免用户卡在"没有数据"上。 */
export function EmptyState({ message, hint, action, className }) {
  return (
    <div
      className={cn(
        "rounded-lg border border-dashed border-border/60 bg-secondary/30 px-4 py-6 text-center",
        className
      )}
    >
      <p className="text-sm text-muted-foreground">{message}</p>
      {hint ? <p className="t-caption mt-1">{hint}</p> : null}
      {action ? <div className="mt-3 flex justify-center">{action}</div> : null}
    </div>
  );
}
