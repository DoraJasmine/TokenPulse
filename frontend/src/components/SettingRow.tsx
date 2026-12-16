import type { ReactNode } from "react";

interface SettingRowProps {
  title: ReactNode;
  description?: ReactNode;
  htmlFor?: string;
  control: ReactNode;
  className?: string;
}

/**
 * Standard transparent setting row: label + description on the left (comfortable measure),
 * control on the right. Rows sit inside a `SettingsCard` body and are separated by hairlines
 * from the parent's `divide-y`; they never draw their own surface.
 */
export function SettingRow({
  title,
  description,
  htmlFor,
  control,
  className = "",
}: SettingRowProps) {
  return (
    <div
      className={`flex flex-col gap-2.5 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-8 ${className}`}
    >
      <div className="min-w-0 max-w-[560px] space-y-0.5">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="block text-[13px] font-medium leading-5 text-foreground">
            {title}
          </label>
        ) : (
          <div className="text-[13px] font-medium leading-5 text-foreground">{title}</div>
        )}
        {description ? (
          <p className="text-[12px] leading-[18px] text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">{control}</div>
    </div>
  );
}
