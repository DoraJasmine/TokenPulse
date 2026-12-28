import type { ReactNode } from "react";

interface SettingRowProps {
  title: ReactNode;
  description?: ReactNode;
  disabledReason?: ReactNode;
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
  disabledReason,
  htmlFor,
  control,
  className = "",
}: SettingRowProps) {
  return (
    <div
      className={`grid grid-cols-1 gap-2.5 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-x-6 ${className}`}
    >
      <div className="min-w-0 max-w-[52ch] space-y-0.5">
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
        {disabledReason ? (
          <p className="text-[11px] leading-[16px] text-muted-foreground/85">{disabledReason}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-self-end">{control}</div>
    </div>
  );
}
