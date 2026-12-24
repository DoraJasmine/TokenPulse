export interface SessionContextBlock {
  tag: string;
  label: string;
  raw: string;
}

export interface PartitionedSessionText {
  visibleText: string;
  contextBlocks: SessionContextBlock[];
}

const CONTEXT_TAG_LABELS = new Map<string, string>([
  ["kettu-guide", "guide"],
  ["kettu-memory", "memory"],
  ["kettu-workspace", "workspace"],
  ["earlier_conversation", "handoff"],
  ["system-reminder", "system"],
  ["ADDITIONAL_METADATA", "metadata"],
]);

const KNOWN_TAG_NAMES = [...CONTEXT_TAG_LABELS.keys()].join("|");
const FENCE_RE = /^```/;
const OPEN_TAG_RE = new RegExp(`^<(${KNOWN_TAG_NAMES})(?:\\s[^>]*)?>`);

/**
 * Splits harness-injected XML context blocks out of a session message for display only.
 * Leaves fenced code blocks untouched and never mutates the underlying raw text.
 */
export function partitionSessionContext(rawText: string): PartitionedSessionText {
  if (!rawText.includes("<")) {
    return { visibleText: rawText, contextBlocks: [] };
  }

  const lines = rawText.split(/\r?\n/);
  const visibleLines: string[] = [];
  const contextBlocks: SessionContextBlock[] = [];
  let inFence = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trimStart();

    if (FENCE_RE.test(trimmed)) {
      inFence = !inFence;
      visibleLines.push(line);
      i += 1;
      continue;
    }

    if (inFence) {
      visibleLines.push(line);
      i += 1;
      continue;
    }

    const match = trimmed.match(OPEN_TAG_RE);
    if (!match) {
      visibleLines.push(line);
      i += 1;
      continue;
    }

    const tag = match[1]!;
    const closeToken = `</${tag}>`;
    const closeIdxSameLine = line.indexOf(closeToken);
    if (closeIdxSameLine !== -1) {
      const openEnd = line.indexOf(">", line.indexOf(`<${tag}`)) + 1;
      const inner = line.slice(openEnd, closeIdxSameLine).trim();
      const after = line.slice(closeIdxSameLine + closeToken.length).trim();
      contextBlocks.push({
        tag,
        label: CONTEXT_TAG_LABELS.get(tag) ?? tag,
        raw: inner,
      });
      if (after) visibleLines.push(after);
      i += 1;
      continue;
    }

    // Multi-line context block: collect until closing tag (if unmatched, keep literal).
    let endLine = -1;
    let afterClose = "";
    const bodyLines: string[] = [];
    const openEnd = line.indexOf(">", line.indexOf(`<${tag}`)) + 1;
    const firstRemainder = line.slice(openEnd);
    if (firstRemainder.trim()) bodyLines.push(firstRemainder);

    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = lines[j]!;
      const closeAt = candidate.indexOf(closeToken);
      if (closeAt !== -1) {
        const beforeClose = candidate.slice(0, closeAt);
        if (beforeClose.trim()) bodyLines.push(beforeClose);
        afterClose = candidate.slice(closeAt + closeToken.length).trim();
        endLine = j;
        break;
      }
      bodyLines.push(candidate);
    }

    if (endLine === -1) {
      visibleLines.push(line);
      i += 1;
      continue;
    }

    contextBlocks.push({
      tag,
      label: CONTEXT_TAG_LABELS.get(tag) ?? tag,
      raw: bodyLines.join("\n").trim(),
    });
    if (afterClose) visibleLines.push(afterClose);
    i = endLine + 1;
  }

  return {
    visibleText: visibleLines.join("\n").replace(/^\s*\n(?=\s*\n)/g, "").trim(),
    contextBlocks,
  };
}

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isMeaningfulSessionTitle(
  title: string | null | undefined,
  sessionId: string,
): boolean {
  const trimmed = (title ?? "").trim();
  if (!trimmed) return false;
  if (trimmed === sessionId) return false;
  if (UUID_LIKE_RE.test(trimmed)) return false;
  return true;
}

/** Extracts a concise single-line snippet for outlines and fallback headings. */
export function cleanPromptSnippet(rawText: string, maxChars = 72): string {
  const { visibleText } = partitionSessionContext(rawText);
  const noXml = visibleText.replace(/<\/?[a-zA-Z][\w-]*[^>]*>/g, " ");
  const stripped = noXml
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^[#>*\-\d.]+\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return "";
  return stripped.length > maxChars ? `${stripped.slice(0, maxChars).trimEnd()}…` : stripped;
}

export function deriveSessionDisplayTitle(
  title: string | null | undefined,
  sessionId: string,
  shortId: string,
  messages: ReadonlyArray<{ role: string; text: string }>,
): string {
  if (isMeaningfulSessionTitle(title, sessionId)) {
    return title!.trim();
  }
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const snippet = cleanPromptSnippet(msg.text, 76);
    if (snippet) return snippet;
  }
  return `会话 ${shortId}`;
}
