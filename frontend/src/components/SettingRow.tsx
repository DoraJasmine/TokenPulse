import type { ReactNode } from "react";

interface SettingRowProps {
  title: ReactNode;
  description?: ReactNode;
  htmlFor?: string;
  control: ReactNode;
  className?: string;
}

/** Standard horizontal setting row (label/description left up to 640px, control right). */
export function SettingRow({
  title,
  description,
  htmlFor,
  control,
  className = "",
}: SettingRowProps) {
  return (
    <div
      className={`flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6 ${className}`}
    >
      <div className="min-w-0 max-w-[640px] space-y-0.5">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="block text-xs font-medium text-foreground">
            {title}
          </label>
        ) : (
          <div className="text-xs font-medium text-foreground">{title}</div>
        )}
        {description ? (
          <p className="text-[11px] leading-[17px] text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">{control}</div>
    </div>
  );
}
