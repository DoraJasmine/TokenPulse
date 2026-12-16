import { useId, type ReactNode } from "react";
import type { SettingsSection } from "../../lib/routing";

/** Page-level heading for one settings section: title, one-line purpose, optional primary action. */
export function SettingsSectionHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="tp-set-header">
      <div className="min-w-0">
        <h1 className="t-set-title">{title}</h1>
        {description ? <p className="t-set-desc mt-1">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

/**
 * One settings group = one `.tp-well`. The header carries the group title, a short description
 * and group-level actions; the body holds transparent rows separated by hairlines (never nested
 * cards). `flush` lets tables run edge to edge under a hairline.
 */
export function SettingsCard({
  title,
  description,
  actions,
  children,
  flush = false,
  className = "",
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  flush?: boolean;
  className?: string;
}) {
  const headingId = useId();
  return (
    <section
      className={`tp-well tp-set-card ${className}`}
      aria-labelledby={title ? headingId : undefined}
    >
      {title ? (
        <header className="tp-set-card-head">
          <div className="min-w-0">
            <h2 id={headingId} className="t-set-group">
              {title}
            </h2>
            {description ? <p className="t-set-desc mt-0.5">{description}</p> : null}
          </div>
          {actions ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
          ) : null}
        </header>
      ) : null}
      <div
        className={flush ? "tp-set-card-flush" : "tp-set-card-body"}
        data-headless={title ? undefined : "true"}
      >
        {children}
      </div>
    </section>
  );
}

export interface SettingsNavItem {
  id: SettingsSection;
  label: string;
  icon: (props: { size?: number; className?: string }) => ReactNode;
  badge?: ReactNode;
}

/**
 * In-page section navigation (shown when the app shell does not already list the sections).
 * Vertical sticky list on wide containers, a single scrollable row on narrow ones.
 */
export function SettingsNav({
  items,
  value,
  onChange,
}: {
  items: readonly SettingsNavItem[];
  value: SettingsSection;
  onChange: (next: SettingsSection) => void;
}) {
  return (
    <nav aria-label="设置分区" className="tp-settings-nav">
      <ul className="tp-settings-nav-list">
        {items.map(({ id, label, icon: Icon, badge }) => {
          const active = value === id;
          return (
            <li key={id} className="shrink-0">
              <button
                type="button"
                aria-current={active ? "page" : undefined}
                data-active={active || undefined}
                onClick={() => onChange(id)}
                className="tp-settings-nav-item"
              >
                <Icon size={14} className="shrink-0 opacity-80" />
                <span className="truncate">{label}</span>
                {badge ? <span className="ml-auto pl-1">{badge}</span> : null}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
