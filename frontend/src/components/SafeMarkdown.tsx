import { Fragment, useState } from "react";
import type { ReactNode } from "react";

interface SafeMarkdownProps {
  text: string;
  highlight?: string;
  className?: string;
  proseMaxWidthClass?: string;
  softBreaks?: "preserve" | "space";
}

type Block =
  | { kind: "code"; lang: string; content: string }
  | { kind: "heading"; level: 1 | 2 | 3 | 4; content: string }
  | { kind: "hr" }
  | { kind: "quote"; lines: string[] }
  | { kind: "list"; ordered: boolean; items: string[]; depths?: number[] }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "paragraph"; lines: string[] };

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isBlockBoundary(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (!line || line.trim() === "") return true;
  if (line.startsWith("```")) return true;
  if (/^#{1,4}\s+/.test(line)) return true;
  if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) return true;
  if (line.includes("|") && idx + 1 < lines.length && isTableSeparator(lines[idx + 1])) return true;
  if (line.startsWith(">")) return true;
  if (/^\s*[-*+]\s+/.test(line)) return true;
  if (/^\s*\d+\.\s+/.test(line)) return true;
  return false;
}

/**
 * Strip `<!-- ... -->` HTML comments outside fenced and inline code spans while preserving
 * any surrounding or trailing non-comment text on the same line.
 */
function stripHtmlCommentsOutsideCode(rawLines: string[]): string[] {
  const out: string[] = [];
  let inFence = false;
  let inComment = false;

  for (const line of rawLines) {
    if (!inComment && line.startsWith("```")) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    const strippedLeading = inComment || line.trimStart().startsWith("<!--");
    let pos = 0;
    let inInlineCode = false;
    let buf = "";
    let sawComment = inComment;

    while (pos < line.length) {
      if (inComment) {
        const close = line.indexOf("-->", pos);
        if (close === -1) {
          pos = line.length;
        } else {
          inComment = false;
          pos = close + 3;
        }
        continue;
      }

      const ch = line[pos];
      if (ch === "`") {
        inInlineCode = !inInlineCode;
        buf += ch;
        pos += 1;
        continue;
      }

      if (!inInlineCode && line.startsWith("<!--", pos)) {
        sawComment = true;
        inComment = true;
        pos += 4;
        continue;
      }

      buf += ch;
      pos += 1;
    }

    if (sawComment) {
      const cleaned = strippedLeading ? buf.trimStart() : buf;
      out.push(cleaned.trim() ? cleaned : "");
    } else {
      out.push(buf);
    }
  }

  return out;
}

const headingTags = ["h3", "h4", "h5", "h6"] as const;

export function parseBlocks(text: string): Block[] {
  const lines = stripHtmlCommentsOutsideCode(text.replace(/\r\n/g, "\n").split("\n"));
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    // Consume the first line even if no block matcher recognizes it.
    const line = lines[i++];
    if (!line.trim()) continue;

    const fence = line.match(/^```([^\n]*)$/);
    if (fence) {
      const lang = fence[1].trim().split(/\s+/, 1)[0];
      const codeLines: string[] = [];
      while (i < lines.length && !lines[i].startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: "code", lang, content: codeLines.join("\n") });
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading[1].length as 1 | 2 | 3 | 4,
        content: heading[2].trim(),
      });
      continue;
    }

    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push({ kind: "hr" });
      continue;
    }

    if (line.includes("|") && i < lines.length && isTableSeparator(lines[i])) {
      const headers = splitTableRow(line);
      i += 1;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i++]));
      }
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    if (line.startsWith(">")) {
      const quoteLines = [line.replace(/^>\s?/, "")];
      while (i < lines.length && lines[i].startsWith(">")) {
        quoteLines.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "quote", lines: quoteLines });
      continue;
    }

    const ordered = /^\s*\d+\.\s+/.test(line);
    const marker = ordered ? /^(\s*)\d+\.\s+/ : /^(\s*)[-*+]\s+/;
    const firstMatch = line.match(marker);
    if (firstMatch) {
      const items = [line.slice(firstMatch[0].length)];
      const depths = [Math.min(2, Math.floor(firstMatch[1].replace(/\t/g, "  ").length / 2))];
      while (i < lines.length) {
        const nextMatch = lines[i].match(marker);
        if (nextMatch) {
          items.push(lines[i].slice(nextMatch[0].length));
          depths.push(Math.min(2, Math.floor(nextMatch[1].replace(/\t/g, "  ").length / 2)));
          i += 1;
          continue;
        }
        // Fold wrapped continuation lines belonging to the active list item.
        if (!isBlockBoundary(lines, i)) {
          const cont = lines[i].trim();
          items[items.length - 1] = `${items[items.length - 1]} ${cont}`;
          i += 1;
          continue;
        }
        break;
      }
      const hasNested = depths.some((d) => d > 0);
      blocks.push(hasNested ? { kind: "list", ordered, items, depths } : { kind: "list", ordered, items });
      continue;
    }

    const paraLines = [line];
    while (i < lines.length && !isBlockBoundary(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ kind: "paragraph", lines: paraLines });
  }

  return blocks;
}

function highlightPlain(text: string, query: string): ReactNode {
  const trimmed = query.trim();
  if (!trimmed) return text;
  const lowerText = text.toLowerCase();
  const lowerQuery = trimmed.toLowerCase();
  const parts: ReactNode[] = [];
  let pos = 0;
  let key = 0;

  while (pos < text.length) {
    const idx = lowerText.indexOf(lowerQuery, pos);
    if (idx === -1) {
      parts.push(text.slice(pos));
      break;
    }
    if (idx > pos) parts.push(text.slice(pos, idx));
    parts.push(
      <mark key={key++} className="rounded-sm bg-warning/35 px-0.5 text-foreground">
        {text.slice(idx, idx + trimmed.length)}
      </mark>,
    );
    pos = idx + trimmed.length;
  }
  return parts;
}

/**
 * Pure React inline formatter: supports `code` and **bold** only.
 * Never renders raw HTML, images, or executable URLs from untrusted transcripts.
 */
function renderInline(text: string, highlight: string): ReactNode {
  const tokenRegex = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(
        <Fragment key={key++}>{highlightPlain(text.slice(lastIndex, match.index), highlight)}</Fragment>,
      );
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key++}
          className="rounded bg-secondary/80 px-1 py-0.5 font-mono text-[11px] text-foreground"
        >
          {highlightPlain(token.slice(1, -1), highlight)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key++} className="font-semibold text-foreground">
          {highlightPlain(token.slice(2, -2), highlight)}
        </strong>,
      );
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    nodes.push(<Fragment key={key++}>{highlightPlain(text.slice(lastIndex), highlight)}</Fragment>);
  }
  return nodes;
}

function CodeBlock({
  lang,
  content,
  highlight,
}: {
  lang: string;
  content: string;
  highlight: string;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard
      ?.writeText(content)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {
        /* ignore */
      });
  };

  return (
    <div className="my-2 min-w-0 border-l-2 border-primary/30 pl-3">
      <div className="flex items-center justify-between gap-2 py-1 text-[10px] text-muted-foreground">
        <span className="truncate font-mono">{lang || "text"}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
        >
          {copied ? "已复制" : "复制代码"}
        </button>
      </div>
      <pre className="overflow-x-auto whitespace-pre pb-1 font-mono text-[11px] leading-relaxed text-foreground">
        {highlightPlain(content, highlight)}
      </pre>
    </div>
  );
}

export function SafeMarkdown({
  text,
  highlight = "",
  className,
  proseMaxWidthClass,
  softBreaks = "preserve",
}: SafeMarkdownProps) {
  const blocks = parseBlocks(text);
  const proseCls = proseMaxWidthClass ? `${proseMaxWidthClass} [overflow-wrap:anywhere]` : "";
  const joinCls = (...parts: Array<string | undefined>) => parts.filter(Boolean).join(" ");
  return (
    <div className={className ?? "space-y-2 text-xs leading-relaxed text-foreground"}>
      {blocks.map((block, idx) => {
        switch (block.kind) {
          case "code":
            return (
              <CodeBlock
                key={idx}
                lang={block.lang}
                content={block.content}
                highlight={highlight}
              />
            );
          case "hr":
            return <hr key={idx} className="my-2 border-border/60" />;
          case "heading": {
            const Heading = headingTags[block.level - 1];
            const cls =
              block.level === 1
                ? "text-sm font-semibold text-foreground"
                : block.level === 2
                  ? "text-xs font-semibold text-foreground"
                  : "pt-1 text-xs font-semibold text-foreground";
            return (
              <Heading key={idx} className={joinCls(cls, proseCls)}>
                {renderInline(block.content, highlight)}
              </Heading>
            );
          }
          case "quote":
            return (
              <blockquote
                key={idx}
                className={joinCls("border-l-2 border-primary/50 pl-2.5 text-muted-foreground", proseCls)}
              >
                {block.lines.map((line, lIdx) => (
                  <p key={lIdx}>{renderInline(line, highlight)}</p>
                ))}
              </blockquote>
            );
          case "table":
            return (
              <div key={idx} className="max-w-full overflow-x-auto rounded-md border border-border/60">
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead className="bg-[hsl(var(--well-sub))] text-muted-foreground">
                    <tr>
                      {block.headers.map((header, hIdx) => (
                        <th key={hIdx} className="border-b border-border/60 px-2.5 py-1.5 font-medium">
                          {renderInline(header, highlight)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50">
                    {block.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        {block.headers.map((_, cIdx) => (
                          <td key={cIdx} className="px-2.5 py-1.5 align-top text-foreground/90">
                            {renderInline(row[cIdx] ?? "", highlight)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "list":
            if (block.ordered) {
              return (
                <ol key={idx} className={joinCls("list-decimal space-y-1 pl-5", proseCls)}>
                  {block.items.map((item, iIdx) => {
                    const depth = block.depths?.[iIdx] ?? 0;
                    return (
                      <li key={iIdx} className={depth === 1 ? "ml-4" : depth >= 2 ? "ml-8" : undefined}>
                        {renderInline(item, highlight)}
                      </li>
                    );
                  })}
                </ol>
              );
            }
            return (
              <ul key={idx} className={joinCls("list-disc space-y-1 pl-5", proseCls)}>
                {block.items.map((item, iIdx) => {
                  const depth = block.depths?.[iIdx] ?? 0;
                  return (
                    <li
                      key={iIdx}
                      className={
                        depth === 1
                          ? "ml-4 list-[circle]"
                          : depth >= 2
                            ? "ml-8 list-[square]"
                            : undefined
                      }
                    >
                      {renderInline(item, highlight)}
                    </li>
                  );
                })}
              </ul>
            );
          case "paragraph":
            if (softBreaks === "space") {
              const joined = block.lines
                .map((l, lIdx) => {
                  const trimmed = lIdx === 0 ? l : l.trimStart();
                  if (lIdx + 1 < block.lines.length && /(?:\s{2}|\\)$/.test(trimmed)) {
                    return `${trimmed.replace(/(?:\s{2}|\\)$/, "")}\n`;
                  }
                  return lIdx + 1 < block.lines.length ? `${trimmed} ` : trimmed;
                })
                .join("");
              return (
                <p key={idx} className={joinCls("whitespace-pre-line break-words", proseCls)}>
                  {renderInline(joined, highlight)}
                </p>
              );
            }
            return (
              <p key={idx} className={joinCls("whitespace-pre-wrap break-words", proseCls)}>
                {block.lines.map((line, lIdx) => (
                  <Fragment key={lIdx}>
                    {lIdx > 0 ? "\n" : null}
                    {renderInline(line, highlight)}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
