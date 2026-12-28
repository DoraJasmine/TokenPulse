import { middleTruncateText } from "./truncateMiddle";

export function MiddleTruncate({
  text,
  maxChars = 56,
  className = "",
  as = "span",
  translate,
}: {
  text: string;
  maxChars?: number;
  className?: string;
  as?: "span" | "p";
  translate?: "yes" | "no";
}) {
  const { display, truncated } = middleTruncateText(text, maxChars);
  const Tag = as;
  return (
    <Tag
      className={`truncate ${className}`}
      data-tooltip={text}
      data-tooltip-truncated={truncated ? undefined : "true"}
      aria-label={truncated ? text : undefined}
      translate={translate}
    >
      {display}
    </Tag>
  );
}
