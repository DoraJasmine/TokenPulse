import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

// Node strips types from .ts, but needs the project's JSX transform for .tsx.
const vite = await createServer({
  root: fileURLToPath(new URL("../../", import.meta.url)),
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const { parseBlocks, SafeMarkdown } = await vite.ssrLoadModule("/src/components/SafeMarkdown.tsx")
  .finally(() => vite.close()) as typeof import("./SafeMarkdown.tsx");

test("metadata fences consume the entire block and resume parsing", () => {
  const markdown = 'before\n```js title="demo"\nconst n = 1;\n```\n```ts:foo\n# literal\n```\nafter';
  // A synchronous parser loop would also block a timer-based test timeout.
  const blocks = runInNewContext("parseBlocks(markdown)", { parseBlocks, markdown }, { timeout: 1000 });
  assert.deepEqual(blocks, [
    { kind: "paragraph", lines: ["before"] },
    { kind: "code", lang: "js", content: "const n = 1;" },
    { kind: "code", lang: "ts:foo", content: "# literal" },
    { kind: "paragraph", lines: ["after"] },
  ]);
});

test("unclosed fences preserve remaining lines as code", () => {
  assert.deepEqual(parseBlocks("```  ts extra\r\n  const a = 1;\r\n- literal"), [
    { kind: "code", lang: "ts", content: "  const a = 1;\n- literal" },
  ]);
});

test("heading levels one through four render below the session and section headings", () => {
  const text = "# One\n## Two\n### Three\n#### Four";
  const html = renderToStaticMarkup(createElement(SafeMarkdown, { text }));
  assert.match(html, /<h3[^>]*>One<\/h3><h4[^>]*>Two<\/h4><h5[^>]*>Three<\/h5><h6[^>]*>Four<\/h6>/);
});

test("paragraphs, lists and quotes keep their first line and separate adjacent blocks", () => {
  assert.deepEqual(parseBlocks("first\nsecond\n- a\n* b\n1. c\n2. d\n> note\n\nend\n#### title\n# "), [
    { kind: "paragraph", lines: ["first", "second"] },
    { kind: "list", ordered: false, items: ["a", "b"] },
    { kind: "list", ordered: true, items: ["c", "d"] },
    { kind: "quote", lines: ["note"] },
    { kind: "paragraph", lines: ["end"] },
    { kind: "heading", level: 4, content: "title" },
    { kind: "paragraph", lines: ["# "] },
  ]);
});

test("nested lists and markdown tables render structurally for release notes", () => {
  const md = "### 优化\n- **外层**：\n  - 内层 `code`\n\n| A | B |\n| --- | --- |\n| 1 | **2** |";
  const blocks = parseBlocks(md);
  assert.deepEqual(blocks, [
    { kind: "heading", level: 3, content: "优化" },
    { kind: "list", ordered: false, items: ["**外层**：", "内层 `code`"], depths: [0, 1] },
    { kind: "table", headers: ["A", "B"], rows: [["1", "**2**"]] },
  ]);
  const html = renderToStaticMarkup(createElement(SafeMarkdown, { text: md }));
  assert.match(html, /<h5[^>]*>优化<\/h5>/);
  assert.match(html, /list-\[circle\]/);
  assert.match(html, /<code[^>]*>code<\/code>/);
  assert.match(html, /<th[^>]*>A<\/th>/);
});

test("strips HTML comments, folds wrapped list continuations, and reflows soft breaks when requested", () => {
  const md = [
    "<!-- GENERATED from README.md",
    "     do not edit manually -->",
    "# Skill Doc",
    "Line one of a",
    "wrapped paragraph.",
    "- **Memory**: stores context",
    "  across multiple lines cleanly.",
    "- Second bullet",
    "continuation line.",
  ].join("\n");
  const blocks = parseBlocks(md);
  assert.deepEqual(blocks, [
    { kind: "heading", level: 1, content: "Skill Doc" },
    { kind: "paragraph", lines: ["Line one of a", "wrapped paragraph."] },
    {
      kind: "list",
      ordered: false,
      items: [
        "**Memory**: stores context across multiple lines cleanly.",
        "Second bullet continuation line.",
      ],
    },
  ]);
  const html = renderToStaticMarkup(createElement(SafeMarkdown, { text: md, softBreaks: "space" }));
  assert.doesNotMatch(html, /GENERATED/);
  assert.match(html, /Line one of a wrapped paragraph\./);
  assert.match(html, /stores context across multiple lines cleanly\./);
});

test("preserves text on the same line after single-line and multi-line HTML comments while keeping code literal", () => {
  const md = [
    "<!-- generated -->保留这段说明",
    "",
    "<!-- multi-line",
    "     comment -->后续正文",
    "",
    "前文<!-- inline -->后文",
    "",
    "保留 `<!-- inline-code -->` 示例",
    "",
    "```html",
    "<!-- keep-in-fence -->",
    "```",
  ].join("\n");
  const blocks = parseBlocks(md);
  assert.deepEqual(blocks, [
    { kind: "paragraph", lines: ["保留这段说明"] },
    { kind: "paragraph", lines: ["后续正文"] },
    { kind: "paragraph", lines: ["前文后文"] },
    { kind: "paragraph", lines: ["保留 `<!-- inline-code -->` 示例"] },
    { kind: "code", lang: "html", content: "<!-- keep-in-fence -->" },
  ]);
  const html = renderToStaticMarkup(createElement(SafeMarkdown, { text: md }));
  assert.match(html, /保留这段说明/);
  assert.match(html, /后续正文/);
  assert.match(html, /前文后文/);
  assert.match(html, /&lt;!-- inline-code --&gt;/);
  assert.match(html, /&lt;!-- keep-in-fence --&gt;/);
  assert.doesNotMatch(html, /generated/);
});

test("recursively parses inline code, KaTeX math, and links inside bold spans", () => {
  const md =
    "**`betterRender` 是面向 Mate 80 Pro 的千万级（$N \\ge 10^7$）渲染系统**（总览 [README.md](file:///G:/betterRender/README.md)）";
  const html = renderToStaticMarkup(createElement(SafeMarkdown, { text: md }));
  assert.match(html, /<strong[^>]*>.*<code[^>]*>betterRender<\/code>.*class="katex".*<\/strong>/);
  assert.doesNotMatch(html, /`betterRender`/);
  assert.doesNotMatch(html, /\$N \\ge/);
  assert.match(html, /class="mrel">≥<\/span>/);
  assert.match(html, /title="G:\/betterRender\/README\.md"/);
  assert.doesNotMatch(html, /href="file:/);
});

test("renders block math via KaTeX and ignores currency amounts", () => {
  const md = "费用约 $5 到 $10。\n\n$$\nE = mc^2\n$$\n\n\\[a^2 + b^2 = c^2\\]";
  const blocks = parseBlocks(md);
  assert.equal(blocks.filter((b) => b.kind === "math").length, 2);
  const html = renderToStaticMarkup(createElement(SafeMarkdown, { text: md }));
  assert.match(html, /费用约 \$5 到 \$10。/);
  assert.match(html, /tp-math-display/);
  assert.match(html, /class="katex-display"/);
});

test("sanitizes unsafe URL schemes, keeps https links safe, and supports italic, strike, and escaped pipes", () => {
  const md = [
    "[Docs](https://example.com/a_(b)) [Bad](javascript:alert(1)) *斜体* ~~旧内容~~ a * b",
    "",
    "| Col A | Col B |",
    "| --- | --- |",
    "| `x\\|y` | [core](file:///G:/app/core/) |",
  ].join("\n");
  const html = renderToStaticMarkup(createElement(SafeMarkdown, { text: md }));
  assert.match(html, /href="https:\/\/example\.com\/a_\(b\)"/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /<em[^>]*>斜体<\/em>/);
  assert.match(html, /<del[^>]*>旧内容<\/del>/);
  assert.match(html, /a \* b/);
  assert.match(html, /<code[^>]*>x\|y<\/code>/);
  assert.match(html, /title="G:\/app\/core\/"/);
});
