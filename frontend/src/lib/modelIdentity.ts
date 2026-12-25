export type ModelFamilyId =
  | "claude"
  | "openai"
  | "grok"
  | "cursor"
  | "gemini"
  | "kimi"
  | "deepseek"
  | "qwen"
  | "glm"
  | "fallback";

export interface ModelFamilyInfo {
  id: ModelFamilyId;
  colorVar: string;
  letter?: string;
}

const FAMILY_META: Record<ModelFamilyId, { colorVar: string; letter?: string }> = {
  claude: { colorVar: "var(--model-claude)" },
  openai: { colorVar: "var(--model-openai)" },
  grok: { colorVar: "var(--model-grok)" },
  cursor: { colorVar: "var(--model-cursor)" },
  gemini: { colorVar: "var(--model-gemini)" },
  kimi: { colorVar: "var(--model-kimi)" },
  deepseek: { colorVar: "var(--model-deepseek)" },
  qwen: { colorVar: "var(--model-qwen)", letter: "Q" },
  glm: { colorVar: "var(--model-glm)", letter: "Z" },
  fallback: { colorVar: "var(--model-fallback)" },
};

function matchExplicitFamily(raw: string): ModelFamilyId | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (/(?:claude|anthropic|(?:^|[^a-z0-9])(?:sonnet|opus|haiku)(?:$|[^a-z0-9]))/.test(s)) {
    return "claude";
  }
  if (/(?:gpt|codex|openai|davinci|chatgpt|(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9]))/.test(s)) {
    return "openai";
  }
  if (/(?:grok|xai)/.test(s)) return "grok";
  if (/(?:cursor|composer)/.test(s)) return "cursor";
  if (/(?:gemini|gemma|google)/.test(s)) return "gemini";
  if (
    /(?:kimi|moonshot|(?:^|[^a-z0-9])(?:k[23]\.[0-9]|k[23](?:$|[-_./])))/.test(s) &&
    !/(?:^|[^a-z0-9])(?:bert|quant|llama|resnet)[-_]?k[23](?:$|[^a-z0-9])/.test(s)
  ) {
    return "kimi";
  }
  if (/deepseek/.test(s)) return "deepseek";
  if (/(?:qwen|qwq)/.test(s)) return "qwen";
  if (/(?:chatglm|zhipu|(?:^|[^a-z0-9])glm(?:[0-9]|$|[^a-z0-9]))/.test(s)) return "glm";
  return null;
}

const CODENAME_PROVIDER_PREFIX_RE =
  /^(?:(?:[a-z0-9._-]+\/)+|(?:openrouter|openai|anthropic|google|vertex|vertex-ai|vertex_ai|bedrock|azure|azure-openai|azure_openai|litellm|kettu-provider|antigravity|cursor|proxy|custom):|(?:us|eu|apac|global|us-gov)\.)/;

function normalizeCodenameInput(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (!s) return "";
  for (let i = 0; i < 6; i += 1) {
    const prev = s;
    s = s
      .replace(/\s*\[\s*(?:1m|200k)\s*\]/g, "")
      .replace(/\s*\((?:high|low|medium|xhigh|minimal|max|thinking)\)\s*$/g, "")
      .replace(/@[^\s()[\]/:]+$/g, "")
      .trim();
    s = s.replace(/^(?:orchestrator|worker)\s+/, "").trim();
    if (s.startsWith("(") && s.endsWith(")") && !s.slice(1, -1).includes("(")) {
      s = s.slice(1, -1).trim();
    }
    s = s.replace(CODENAME_PROVIDER_PREFIX_RE, "").trim();
    if (s === prev) break;
  }
  return s;
}

function matchCodenameFamily(raw: string): ModelFamilyId | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (/^auto$/.test(s)) return "cursor";
  const normalized = normalizeCodenameInput(s);
  if (!normalized) return null;
  if (/(?:^|[^a-z0-9])(?:fable|mythos)(?:$|[^a-z0-9])/.test(normalized)) {
    return "claude";
  }
  if (
    /^(?:neon|hydrogen|helium|carbon|argon|atria)(?:[-_ ](?:eap|high|medium|low|xhigh|minimal|max|thinking))*$/.test(
      normalized,
    )
  ) {
    return "gemini";
  }
  return null;
}

/**
 * Resolve model visual family using deterministic precedence:
 * 1) explicit family tokens in raw model ID
 * 2) known internal codenames in raw model ID (Neon/Hydrogen/Argon/Atria/Fable/Mythos/auto)
 * 3) explicit family tokens in display label
 * 4) known internal codenames in display label
 * 5) fallback initial glyph
 */
export function resolveModelFamily(model?: string | null, label?: string | null): ModelFamilyInfo {
  const m = String(model || "");
  const l = String(label || "");
  const id =
    matchExplicitFamily(m) ??
    matchCodenameFamily(m) ??
    matchExplicitFamily(l) ??
    matchCodenameFamily(l) ??
    "fallback";

  const meta = FAMILY_META[id];
  if (id === "fallback") {
    const ch = (l.trim() || m.trim() || "?")[0] || "?";
    return { id, colorVar: meta.colorVar, letter: ch.toUpperCase() };
  }
  return { id, colorVar: meta.colorVar, letter: meta.letter };
}
