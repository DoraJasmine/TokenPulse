import type { ReactNode } from "react";
import { IconCheck, IconClose, IconCopy, IconRefresh } from "./Icons";

export type MorphActionState = "idle" | "loading" | "done" | "error";

/**
 * Stacked icon cross-morph without layout shift.
 * Keeps copy/refresh/status feedback crisp inside fixed-size controls.
 */
export function StatusMorphIcon({
  state,
  idleIcon,
  doneIcon,
  loadingIcon,
  errorIcon,
  size = 12,
  doneClassName = "text-success",
  className = "",
}: {
  state: MorphActionState;
  idleIcon?: ReactNode;
  doneIcon?: ReactNode;
  loadingIcon?: ReactNode;
  errorIcon?: ReactNode;
  size?: number;
  doneClassName?: string;
  className?: string;
}) {
  const slots: Array<{ key: MorphActionState; node: ReactNode }> = [
    { key: "idle", node: idleIcon ?? <IconCopy size={size} /> },
    {
      key: "loading",
      node: loadingIcon ?? <IconRefresh size={size} className="icon-spin" />,
    },
    {
      key: "done",
      node: doneIcon ?? <IconCheck size={size} strokeWidth={2.2} className={doneClassName} />,
    },
    {
      key: "error",
      node: errorIcon ?? <IconClose size={size} strokeWidth={2.1} className="text-destructive" />,
    },
  ];

  return (
    <span
      aria-hidden="true"
      className={`inline-grid shrink-0 place-items-center ${className}`}
      style={{ width: size, height: size }}
    >
      {slots.map(({ key, node }) => (
        <span
          key={key}
          data-active={state === key ? "true" : "false"}
          className="tp-morph-item col-start-1 row-start-1 inline-flex items-center justify-center"
        >
          {node}
        </span>
      ))}
    </span>
  );
}

export function CopyMorphIcon({
  copied,
  idleIcon,
  size = 12,
  doneClassName = "text-success",
  className = "",
}: {
  copied: boolean;
  idleIcon?: ReactNode;
  size?: number;
  doneClassName?: string;
  className?: string;
}) {
  return (
    <StatusMorphIcon
      state={copied ? "done" : "idle"}
      idleIcon={idleIcon ?? <IconCopy size={size} />}
      size={size}
      doneClassName={doneClassName}
      className={className}
    />
  );
}
