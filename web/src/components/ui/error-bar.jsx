import { AlertCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

/** 统一的错误条：图标 + 可换行文案 + 可选重试，替代各页面各写一套的 destructive 样式。 */
export function ErrorBar({ message, onRetry, retryLabel, size = "md", className }) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className={cn(
        "flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 text-destructive",
        size === "sm" ? "px-3 py-2 text-xs" : "px-4 py-3 text-sm",
        className
      )}
    >
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {onRetry ? (
        <Button variant="ghost" size="sm" className="-my-1 h-7 shrink-0 px-2" onClick={onRetry}>
          {retryLabel}
        </Button>
      ) : null}
    </div>
  );
}
