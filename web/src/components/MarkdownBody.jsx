import React, { useState } from "react";
import { Check, Copy } from "lucide-react";
import { cn } from "@/lib/utils";

export function highlightText(str, query, keyPrefix = "hl") {
  const s = typeof str === "string" ? str : String(str ?? "");
  const q = typeof query === "string" ? query.trim() : "";
  if (!s || !q) return s;
  const lower = s.toLowerCase();
  const needle = q.toLowerCase();
  const out = [];
  let pos = 0;
  let k = 0;
  while (pos < s.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) {
      out.push(s.slice(pos));
      break;
    }
    if (idx > pos) out.push(s.slice(pos, idx));
    out.push(
      <mark
        key={`${keyPrefix}-${k++}`}
        className="rounded-sm bg-amber-200/85 px-0.5 text-foreground dark:bg-amber-500/40"
      >
        {s.slice(idx, idx + needle.length)}
      </mark>
    );
    pos = idx + needle.length;
  }
  return out.length === 1 && typeof out[0] === "string" ? out[0] : out;
}

function isSafeHref(url) {
  const s = String(url || "").trim();
  if (!s) return false;
  return /^(https?:\/\/|\/|#)/i.test(s);
}

/**
 * Parse inline markdown spans (code, links, bold, italic, strikethrough) into React nodes.
 * Zero dangerouslySetInnerHTML — safe by construction.
 */
function renderInline(text, keyPrefix = "in", highlightQuery = "") {
  if (!text) return null;
  const nodes = [];
  const tokenRe =
    /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\))|(\*\*([^*\n]+)\*\*)|(__([^_\n]+)__)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*)/g;
  let last = 0;
  let idx = 0;
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) {
      nodes.push(highlightText(text.slice(last, m.index), highlightQuery, `${keyPrefix}-t-${idx}`));
    }
    const key = `${keyPrefix}-${idx++}`;
    if (m[1]) {
      nodes.push(
        <code
          key={key}
          className="rounded bg-secondary/90 px-1.5 py-0.5 font-mono text-[0.85em] text-foreground border border-border/50"
        >
          {highlightText(m[1].slice(1, -1), highlightQuery, `${key}-c`)}
        </code>
      );
    } else if (m[2]) {
      const label = m[3];
      const href = m[4];
      if (isSafeHref(href)) {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline underline-offset-2 hover:opacity-80 break-all"
          >
            {highlightText(label, highlightQuery, `${key}-a`)}
          </a>
        );
      } else {
        nodes.push(highlightText(label, highlightQuery, `${key}-a`));
      }
    } else if (m[5]) {
      nodes.push(<strong key={key} className="font-semibold text-foreground">{renderInline(m[6], key, highlightQuery)}</strong>);
    } else if (m[7]) {
      nodes.push(<strong key={key} className="font-semibold text-foreground">{renderInline(m[8], key, highlightQuery)}</strong>);
    } else if (m[9]) {
      nodes.push(<del key={key} className="opacity-70">{renderInline(m[10], key, highlightQuery)}</del>);
    } else if (m[11]) {
      nodes.push(<em key={key} className="italic">{renderInline(m[12], key, highlightQuery)}</em>);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    nodes.push(highlightText(text.slice(last), highlightQuery, `${keyPrefix}-e`));
  }
  return nodes;
}

function CodeBlock({ lang, code, copyLabel, copiedLabel, highlightQuery }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!navigator?.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* ignore */
    }
  };
  return (
    <div className="my-2 overflow-hidden rounded-md border border-border bg-secondary/55">
      <div className="flex items-center justify-between border-b border-border/70 bg-secondary/80 px-3 py-1 text-[11px] text-muted-foreground">
        <span className="font-mono lowercase">{lang || "code"}</span>
        <button
          type="button"
          onClick={copy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-background/60 hover:text-foreground"
        >
          {copied ? <Check className="h-3 w-3 text-success" aria-hidden /> : <Copy className="h-3 w-3" aria-hidden />}
          <span>{copied ? copiedLabel : copyLabel}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-foreground">
        <code>{highlightText(code, highlightQuery, "cb")}</code>
      </pre>
    </div>
  );
}

function splitTableCells(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function isTableSeparator(line) {
  const s = line.trim();
  return /^\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/.test(s) || /^\|(\s*:?-+:?\s*\|)+$/.test(s);
}

/**
 * Lightweight, XSS-safe Markdown block & inline renderer for session transcripts.
 */
export const MarkdownBody = React.memo(function MarkdownBody({
  text,
  className,
  copyLabel = "Copy",
  copiedLabel = "Copied",
  highlightQuery = "",
}) {
  if (typeof text !== "string" || !text.trim()) return null;

  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block: ``` or ~~~
    const fence = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const marker = fence[2];
      const lang = fence[3].trim();
      const codeLines = [];
      i += 1;
      while (i < lines.length) {
        if (lines[i].trim().startsWith(marker[0].repeat(marker.length))) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    // Heading: #..######
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // GFM Table
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = splitTableCells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitTableCells(lines[i]));
        i += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && (/^\s*>\s?/.test(lines[i]) || (lines[i].trim() && quoteLines.length > 0 && !/^(#{1,6}\s|```|[-*+]\s|\d+[.)]\s)/.test(lines[i])))) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "quote", text: quoteLines.join("\n") });
      continue;
    }

    // Lists (-, *, +, or 1.)
    const ulMatch = line.match(/^(\s*)([-*+])\s+(.*)$/);
    const olMatch = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const items = [];
      while (i < lines.length) {
        const cur = lines[i];
        const m = ordered
          ? cur.match(/^(\s*)(\d+)[.)]\s+(.*)$/)
          : cur.match(/^(\s*)([-*+])\s+(.*)$/);
        if (m) {
          items.push(m[3]);
          i += 1;
        } else if (cur.trim() && /^\s{2,}\S/.test(cur) && items.length > 0) {
          items[items.length - 1] += `\n${cur.trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ type: ordered ? "ol" : "ul", items });
      continue;
    }

    // Paragraph (consume consecutive non-block lines)
    const para = [];
    while (i < lines.length) {
      const cur = lines[i];
      if (!cur.trim()) break;
      if (
        /^\s*(`{3,}|~{3,})/.test(cur) ||
        /^#{1,6}\s+/.test(cur) ||
        /^\s*(?:[-*_]\s*){3,}$/.test(cur) ||
        /^\s*>\s?/.test(cur) ||
        /^\s*([-*+]|\d+[.)])\s+/.test(cur)
      ) {
        break;
      }
      if (cur.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
      para.push(cur);
      i += 1;
    }
    if (para.length) {
      blocks.push({ type: "p", text: para.join("\n") });
    }
  }

  return (
    <div className={cn("space-y-2 text-sm leading-relaxed text-foreground break-words", className)}>
      {blocks.map((b, bi) => {
        if (b.type === "code") {
          return (
            <CodeBlock
              key={bi}
              lang={b.lang}
              code={b.code}
              copyLabel={copyLabel}
              copiedLabel={copiedLabel}
              highlightQuery={highlightQuery}
            />
          );
        }
        if (b.type === "heading") {
          const sizes = [
            "text-base font-semibold mt-3",
            "text-[15px] font-semibold mt-2.5",
            "text-sm font-semibold mt-2",
            "text-sm font-medium mt-2",
            "text-xs font-semibold uppercase tracking-wide mt-1.5",
            "text-xs font-medium text-muted-foreground mt-1.5",
          ];
          const cls = sizes[Math.min(b.level - 1, sizes.length - 1)];
          return (
            <div key={bi} className={cls}>
              {renderInline(b.text, `h-${bi}`, highlightQuery)}
            </div>
          );
        }
        if (b.type === "hr") {
          return <hr key={bi} className="my-2 border-border/70" />;
        }
        if (b.type === "quote") {
          return (
            <blockquote
              key={bi}
              className="border-l-2 border-primary/50 pl-3 text-muted-foreground italic"
            >
              {b.text.split("\n").map((ql, qi) => (
                <p key={qi}>{renderInline(ql, `q-${bi}-${qi}`, highlightQuery)}</p>
              ))}
            </blockquote>
          );
        }
        if (b.type === "ul") {
          return (
            <ul key={bi} className="list-disc space-y-1 pl-5">
              {b.items.map((item, ii) => (
                <li key={ii}>{renderInline(item, `ul-${bi}-${ii}`, highlightQuery)}</li>
              ))}
            </ul>
          );
        }
        if (b.type === "ol") {
          return (
            <ol key={bi} className="list-decimal space-y-1 pl-5">
              {b.items.map((item, ii) => (
                <li key={ii}>{renderInline(item, `ol-${bi}-${ii}`, highlightQuery)}</li>
              ))}
            </ol>
          );
        }
        if (b.type === "table") {
          return (
            <div key={bi} className="my-2 overflow-x-auto rounded-md border border-border">
              <table className="w-full border-collapse text-xs">
                <thead className="bg-secondary/70">
                  <tr>
                    {b.headers.map((h, hi) => (
                      <th key={hi} className="border-b border-border px-2.5 py-1.5 text-left font-medium text-foreground">
                        {renderInline(h, `th-${bi}-${hi}`, highlightQuery)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {b.rows.map((r, ri) => (
                    <tr key={ri} className="hover:bg-secondary/30">
                      {b.headers.map((_, ci) => (
                        <td key={ci} className="px-2.5 py-1.5 text-foreground/90">
                          {renderInline(r[ci] || "", `td-${bi}-${ri}-${ci}`, highlightQuery)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return (
          <p key={bi} className="whitespace-pre-wrap">
            {renderInline(b.text, `p-${bi}`, highlightQuery)}
          </p>
        );
      })}
    </div>
  );
});
