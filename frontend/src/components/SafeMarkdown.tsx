import { Fragment, useState } from "react";
import type { ReactNode } from "react";

interface SafeMarkdownProps {
  text: string;
  highlight?: string;
}

type Block =
  | { kind: "code"; lang: string; content: string }
  | { kind: "heading"; level: 1 | 2 | 3; content: string }
  | { kind: "quote"; lines: string[] }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "paragraph"; lines: string[] };

function parseBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    const fence = line.match(/^```([A-Za-z0-9_+-]*)\s*$/);
    if (fence) {
      const lang = fence[1] || "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: "code", lang, content: codeLines.join("\n") });
      continue;
    }

    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading[1].length as 1 | 2 | 3,
        content: heading[2].trim(),
      });
      i += 1;
      continue;
    }

    if (line.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].startsWith(">")) {
        quoteLines.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "quote", lines: quoteLines });
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: true, items });
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].startsWith("```") &&
      !/^#{1,3}\s+/.test(lines[i]) &&
      !lines[i].startsWith(">") &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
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
      <mark key={key++} className="rounded-xs bg-warning/35 px-0.5 text-foreground">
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
    <div className="my-2 overflow-hidden rounded-md border border-border/70 bg-background/80">
      <div className="flex items-center justify-between border-b border-border/50 bg-secondary/40 px-2.5 py-1 text-[10px] text-muted-foreground">
        <span className="font-mono">{lang || "text"}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
        >
          {copied ? "已复制" : "复制代码"}
        </button>
      </div>
      <pre className="overflow-x-auto p-2.5 font-mono text-[11px] leading-relaxed text-foreground">
        {highlightPlain(content, highlight)}
      </pre>
    </div>
  );
}

export function SafeMarkdown({ text, highlight = "" }: SafeMarkdownProps) {
  const blocks = parseBlocks(text);
  return (
    <div className="space-y-2 text-xs leading-relaxed text-foreground">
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
          case "heading": {
            const cls =
              block.level === 1
                ? "text-sm font-semibold text-foreground"
                : block.level === 2
                  ? "text-xs font-semibold text-foreground"
                  : "text-xs font-medium text-foreground";
            return (
              <div key={idx} className={cls}>
                {renderInline(block.content, highlight)}
              </div>
            );
          }
          case "quote":
            return (
              <blockquote
                key={idx}
                className="border-l-2 border-primary/50 pl-2.5 text-muted-foreground"
              >
                {block.lines.map((line, lIdx) => (
                  <p key={lIdx}>{renderInline(line, highlight)}</p>
                ))}
              </blockquote>
            );
          case "list":
            if (block.ordered) {
              return (
                <ol key={idx} className="list-decimal space-y-1 pl-5">
                  {block.items.map((item, iIdx) => (
                    <li key={iIdx}>{renderInline(item, highlight)}</li>
                  ))}
                </ol>
              );
            }
            return (
              <ul key={idx} className="list-disc space-y-1 pl-5">
                {block.items.map((item, iIdx) => (
                  <li key={iIdx}>{renderInline(item, highlight)}</li>
                ))}
              </ul>
            );
          case "paragraph":
            return (
              <p key={idx} className="whitespace-pre-wrap break-words">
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
