import { Button } from "../components/Button";
import { CopyMorphIcon } from "../components/MorphIcon";

export function CopyFilterButton({ copied, onCopy }: { copied: boolean; onCopy: () => void }) {
  const label = copied ? "已复制链接" : "复制筛选链接";
  const linkIcon = (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7L12 5M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7L12 19" />
    </svg>
  );
  return (
    <Button active={copied} onClick={onCopy} title={label} aria-label={label}>
      <CopyMorphIcon copied={copied} idleIcon={linkIcon} size={14} />
      <span className="tp-action-label inline-grid place-items-center">
        <span aria-hidden="true" className="pointer-events-none invisible col-start-1 row-start-1 select-none">
          复制筛选链接
        </span>
        <span className="col-start-1 row-start-1">{label}</span>
      </span>
    </Button>
  );
}
