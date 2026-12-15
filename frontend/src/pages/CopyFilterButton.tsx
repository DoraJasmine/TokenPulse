import { Button } from "../components/Button";
import { IconCheck } from "../components/Icons";

export function CopyFilterButton({ copied, onCopy }: { copied: boolean; onCopy: () => void }) {
  const label = copied ? "已复制链接" : "复制筛选链接";
  return (
    <Button active={copied} onClick={onCopy} title={label} aria-label={label}>
      {copied ? <IconCheck size={14} /> : (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" aria-hidden>
          <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7L12 5M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7L12 19" />
        </svg>
      )}
      <span className="tp-action-label">{label}</span>
    </Button>
  );
}
