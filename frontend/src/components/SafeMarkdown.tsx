import { Fragment, memo, useState } from "react";
import type { ReactNode } from "react";
import katex from "katex";
import { desktopOpenExternal, isDesktopRuntime } from "../lib/desktop";

interface SafeMarkdownProps {
  text: string;
  highlight?: string;
  className?: string;
  proseMaxWidthClass?: string;
  softBreaks?: "preserve" | "space";
}

type Block =
  | { kind: "code"; lang: string; content: string }
  | { kind: "math"; content: string }
  | { kind: "heading"; level: 1 | 2 | 3 | 4; content: string }
  | { kind: "hr" }
  | { kind: "quote"; lines: string[] }
  | { kind: "list"; ordered: boolean; items: string[]; depths?: number[] }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "paragraph"; lines: string[] };

const MAX_INLINE_DEPTH = 6;
const KATEX_CACHE_LIMIT = 256;
const katexHtmlCache = new Map<string, string>();

function renderKatexToHtmlCached(tex: string, displayMode: boolean): string {
  const key = `${displayMode ? "D" : "I"}\0${tex}`;
  const cached = katexHtmlCache.get(key);
  if (cached !== undefined) return cached;
  const html = katex.renderToString(tex, {
    displayMode,
    throwOnError: false,
    trust: false,
    strict: "ignore",
    output: "htmlAndMathml",
  });
  if (katexHtmlCache.size >= KATEX_CACHE_LIMIT) {
    const oldest = katexHtmlCache.keys().next().value;
    if (oldest !== undefined) katexHtmlCache.delete(oldest);
  }
  katexHtmlCache.set(key, html);
  return html;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

/** Split a GFM table row while respecting escaped `\|` and inline backtick code spans. */
function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let buf = "";
  let inCode = false;
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
      buf += "|";
      i += 2;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(buf.trim());
      buf = "";
      i += 1;
      continue;
    }
    buf += ch;
    i += 1;
  }
  cells.push(buf.trim());
  return cells;
}

function isDisplayMathOpen(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("$$") || trimmed.startsWith("\\[");
}

function isBlockBoundary(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (!line || line.trim() === "") return true;
  if (line.startsWith("```")) return true;
  if (isDisplayMathOpen(line)) return true;
  if (/^#{1,4}\s+/.test(line)) return true;
  if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) return true;
  if (line.includes("|") && idx + 1 < lines.length && isTableSeparator(lines[idx + 1]!)) return true;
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
    const line = lines[i++]!;
    if (!line.trim()) continue;

    const fence = line.match(/^```([^\n]*)$/);
    if (fence) {
      const lang = fence[1]!.trim().split(/\s+/, 1)[0] ?? "";
      const codeLines: string[] = [];
      while (i < lines.length && !lines[i]!.startsWith("```")) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: "code", lang, content: codeLines.join("\n") });
      continue;
    }

    const trimmedLine = line.trim();
    if (trimmedLine.startsWith("$$") || trimmedLine.startsWith("\\[")) {
      const isDollar = trimmedLine.startsWith("$$");
      const closeToken = isDollar ? "$$" : "\\]";
      const openLen = 2;
      const closeIdxSame = trimmedLine.indexOf(closeToken, openLen);
      if (closeIdxSame !== -1 && trimmedLine.slice(closeIdxSame + closeToken.length).trim() === "") {
        const inner = trimmedLine.slice(openLen, closeIdxSame).trim();
        if (inner) {
          blocks.push({ kind: "math", content: inner });
          continue;
        }
      } else if (trimmedLine.length === openLen || !trimmedLine.includes(closeToken)) {
        const mathLines: string[] = [];
        const firstRest = trimmedLine.slice(openLen);
        if (firstRest.trim()) mathLines.push(firstRest);
        let endIdx = -1;
        for (let j = i; j < lines.length; j++) {
          const candidate = lines[j]!.trim();
          const closeAt = candidate.indexOf(closeToken);
          if (closeAt !== -1) {
            const before = candidate.slice(0, closeAt);
            if (before.trim()) mathLines.push(before);
            endIdx = j;
            break;
          }
          mathLines.push(lines[j]!);
        }
        if (endIdx !== -1 && mathLines.join("\n").trim()) {
          i = endIdx + 1;
          blocks.push({ kind: "math", content: mathLines.join("\n").trim() });
          continue;
        }
      }
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading[1]!.length as 1 | 2 | 3 | 4,
        content: heading[2]!.trim(),
      });
      continue;
    }

    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push({ kind: "hr" });
      continue;
    }

    if (line.includes("|") && i < lines.length && isTableSeparator(lines[i]!)) {
      const headers = splitTableRow(line);
      i += 1;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() !== "" && lines[i]!.includes("|")) {
        rows.push(splitTableRow(lines[i++]!));
      }
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    if (line.startsWith(">")) {
      const quoteLines = [line.replace(/^>\s?/, "")];
      while (i < lines.length && lines[i]!.startsWith(">")) {
        quoteLines.push(lines[i]!.replace(/^>\s?/, ""));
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
      const depths = [Math.min(2, Math.floor(firstMatch[1]!.replace(/\t/g, "  ").length / 2))];
      while (i < lines.length) {
        const nextMatch = lines[i]!.match(marker);
        if (nextMatch) {
          items.push(lines[i]!.slice(nextMatch[0].length));
          depths.push(Math.min(2, Math.floor(nextMatch[1]!.replace(/\t/g, "  ").length / 2)));
          i += 1;
          continue;
        }
        // Fold wrapped continuation lines belonging to the active list item.
        if (!isBlockBoundary(lines, i)) {
          const cont = lines[i]!.trim();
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
      paraLines.push(lines[i]!);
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

function renderKatex(tex: string, displayMode: boolean): ReactNode {
  const trimmed = tex.trim();
  if (!trimmed) return null;
  try {
    const html = renderKatexToHtmlCached(trimmed, displayMode);
    if (displayMode) {
      return (
        <div
          className="tp-math-display my-2 overflow-x-auto py-1 text-foreground"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      );
    }
    return (
      <span
        className="tp-math-inline text-foreground"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  } catch {
    return (
      <code className="rounded bg-secondary/80 px-1 py-0.5 font-mono text-[11px] text-foreground">
        {displayMode ? `$$${trimmed}$$` : `$${trimmed}$`}
      </code>
    );
  }
}

function decodeFileUrlLabel(url: string): string {
  const raw = url.replace(/^file:\/\/\/?/i, "");
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Find closing delimiter outside inline backtick code spans. */
function findClosingDelimiter(text: string, start: number, delimiter: string): number {
  let i = start;
  let inCode = false;
  let codeTicks = 0;

  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (text[i + run] === "`") run += 1;
      if (!inCode) {
        inCode = true;
        codeTicks = run;
      } else if (run === codeTicks) {
        inCode = false;
        codeTicks = 0;
      }
      i += run;
      continue;
    }
    if (!inCode && text[i] === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (!inCode && text.startsWith(delimiter, i)) {
      return i;
    }
    i += 1;
  }
  return -1;
}

/** Parse `[label](url)` starting at `pos` (where `text[pos] === "["`), allowing balanced parens in URL. */
function tryParseLink(text: string, pos: number): { label: string; url: string; end: number } | null {
  let i = pos + 1;
  let bracketDepth = 1;
  while (i < text.length && bracketDepth > 0) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    i += 1;
  }
  if (bracketDepth !== 0 || text[i] !== "(") return null;
  const label = text.slice(pos + 1, i - 1);
  let j = i + 1;
  let parenDepth = 1;
  while (j < text.length && parenDepth > 0) {
    const ch = text[j]!;
    if (ch === "\\" && j + 1 < text.length) {
      j += 2;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    j += 1;
  }
  if (parenDepth !== 0) return null;
  const url = text.slice(i + 1, j - 1).trim();
  if (!url || /\s/.test(url)) return null;
  return { label, url, end: j };
}

/**
 * Pure React recursive inline formatter: supports `` `code` ``, KaTeX math (`$...$`, `$$...$$`,
 * `\(...\)`), safe `[label](url)` links (`https?://` external, `file://` rendered as static path
 * chip), `**bold**`, `*italic*`, and `~~strike~~`. Never renders raw HTML or executable URLs.
 */
export function renderInline(text: string, highlight: string, depth = 0): ReactNode {
  if (!text) return null;
  if (depth >= MAX_INLINE_DEPTH) return highlightPlain(text, highlight);

  const nodes: ReactNode[] = [];
  let plain = "";
  let key = 0;
  let i = 0;

  const flushPlain = () => {
    if (!plain) return;
    nodes.push(<Fragment key={key++}>{highlightPlain(plain, highlight)}</Fragment>);
    plain = "";
  };

  while (i < text.length) {
    const ch = text[i]!;

    // Escaped markdown punctuation (leave Windows paths like G:\foo untouched)
    if (
      ch === "\\" &&
      i + 1 < text.length &&
      (text[i + 1] === "$" || text[i + 1] === "*" || text[i + 1] === "`" || text[i + 1] === "|")
    ) {
      plain += text[i + 1]!;
      i += 2;
      continue;
    }

    // Inline code (`...` or ``...``)
    if (ch === "`") {
      let ticks = 0;
      while (text[i + ticks] === "`") ticks += 1;
      const closeIdx = text.indexOf("`".repeat(ticks), i + ticks);
      if (closeIdx !== -1 && !text.slice(i + ticks, closeIdx).includes("\n")) {
        flushPlain();
        const codeContent = text.slice(i + ticks, closeIdx);
        nodes.push(
          <code
            key={key++}
            className="rounded bg-secondary/80 px-1 py-0.5 font-mono text-[11px] text-foreground"
          >
            {highlightPlain(codeContent, highlight)}
          </code>,
        );
        i = closeIdx + ticks;
        continue;
      }
      plain += "`".repeat(ticks);
      i += ticks;
      continue;
    }

    // Inline LaTeX \( ... \)
    if (ch === "\\" && text[i + 1] === "(") {
      const closeIdx = text.indexOf("\\)", i + 2);
      if (closeIdx !== -1) {
        flushPlain();
        const tex = text.slice(i + 2, closeIdx);
        nodes.push(<Fragment key={key++}>{renderKatex(tex, false)}</Fragment>);
        i = closeIdx + 2;
        continue;
      }
    }

    // Inline LaTeX $...$ (or inline $$...$$). Guard against currency like "$5 and $10".
    if (ch === "$") {
      const isDouble = text[i + 1] === "$";
      if (isDouble) {
        const closeIdx = text.indexOf("$$", i + 2);
        if (closeIdx !== -1 && closeIdx > i + 2) {
          flushPlain();
          const tex = text.slice(i + 2, closeIdx);
          nodes.push(<Fragment key={key++}>{renderKatex(tex, false)}</Fragment>);
          i = closeIdx + 2;
          continue;
        }
      } else {
        const next = text[i + 1];
        if (next && !/\s/.test(next) && next !== "$") {
          let closeIdx = -1;
          for (let j = i + 1; j < text.length; j++) {
            const cj = text[j]!;
            if (cj === "\n") break;
            if (cj === "\\") {
              j += 1;
              continue;
            }
            if (cj === "$") {
              const prev = text[j - 1];
              const after = text[j + 1];
              if (prev && !/\s/.test(prev) && (!after || !/\d/.test(after))) {
                closeIdx = j;
              }
              break;
            }
          }
          if (closeIdx !== -1) {
            flushPlain();
            const tex = text.slice(i + 1, closeIdx);
            nodes.push(<Fragment key={key++}>{renderKatex(tex, false)}</Fragment>);
            i = closeIdx + 1;
            continue;
          }
        }
      }
    }

    // Markdown link [label](url)
    if (ch === "[") {
      const parsed = tryParseLink(text, i);
      if (parsed) {
        flushPlain();
        const { label, url, end } = parsed;
        if (/^https?:\/\//i.test(url)) {
          nodes.push(
            <a
              key={key++}
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => {
                if (isDesktopRuntime()) {
                  event.preventDefault();
                  void desktopOpenExternal(url);
                }
              }}
              className="text-primary underline decoration-primary/40 underline-offset-2 transition-colors hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              {renderInline(label || url, highlight, depth + 1)}
            </a>,
          );
        } else if (/^file:\/\//i.test(url)) {
          const decodedPath = decodeFileUrlLabel(url);
          nodes.push(
            <span
              key={key++}
              title={decodedPath}
              className="rounded bg-secondary/70 px-1 py-0.5 font-mono text-[11px] text-foreground/90"
            >
              {label ? renderInline(label, highlight, depth + 1) : decodedPath}
            </span>,
          );
        } else {
          // Reject unsafe schemes (javascript:, data:, etc.) and show only safe label text.
          nodes.push(<Fragment key={key++}>{renderInline(label, highlight, depth + 1)}</Fragment>);
        }
        i = end;
        continue;
      }
    }

    // Bold **...** (recursively parses inner code, math, links, italic)
    if (ch === "*" && text[i + 1] === "*") {
      const closeIdx = findClosingDelimiter(text, i + 2, "**");
      if (closeIdx !== -1 && closeIdx > i + 2 && !text.slice(i + 2, closeIdx).includes("\n")) {
        flushPlain();
        nodes.push(
          <strong key={key++} className="font-semibold text-foreground">
            {renderInline(text.slice(i + 2, closeIdx), highlight, depth + 1)}
          </strong>,
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // Strikethrough ~~...~~
    if (ch === "~" && text[i + 1] === "~") {
      const closeIdx = findClosingDelimiter(text, i + 2, "~~");
      if (closeIdx !== -1 && closeIdx > i + 2 && !text.slice(i + 2, closeIdx).includes("\n")) {
        flushPlain();
        nodes.push(
          <del key={key++} className="text-muted-foreground line-through">
            {renderInline(text.slice(i + 2, closeIdx), highlight, depth + 1)}
          </del>,
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // Italic *...* (require non-space inside bounds so `a * b` stays literal)
    if (ch === "*" && text[i + 1] && !/\s/.test(text[i + 1]!) && text[i + 1] !== "*") {
      const closeIdx = findClosingDelimiter(text, i + 1, "*");
      if (
        closeIdx !== -1 &&
        closeIdx > i + 1 &&
        !/\s/.test(text[closeIdx - 1]!) &&
        !text.slice(i + 1, closeIdx).includes("\n")
      ) {
        flushPlain();
        nodes.push(
          <em key={key++} className="italic">
            {renderInline(text.slice(i + 1, closeIdx), highlight, depth + 1)}
          </em>,
        );
        i = closeIdx + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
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

export const SafeMarkdown = memo(function SafeMarkdown({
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
          case "math":
            return <Fragment key={idx}>{renderKatex(block.content, true)}</Fragment>;
          case "hr":
            return <hr key={idx} className="my-2 border-border/45" />;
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
              <div key={idx} className="max-w-full overflow-x-auto rounded-md border border-border/45">
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead className="bg-[hsl(var(--well-sub))] text-muted-foreground">
                    <tr>
                      {block.headers.map((header, hIdx) => (
                        <th key={hIdx} className="border-b border-border/45 px-2.5 py-1.5 font-medium">
                          {renderInline(header, highlight)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/45">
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
});
