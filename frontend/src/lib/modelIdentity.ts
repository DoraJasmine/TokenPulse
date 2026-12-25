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
  if (/(?:claude|anthropic|sonnet|opus|haiku)/.test(s)) return "claude";
  if (/(?:gpt|codex|openai|davinci|chatgpt|(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9]))/.test(s)) {
    return "openai";
  }
  if (/(?:grok|xai)/.test(s)) return "grok";
  if (/(?:cursor|composer)/.test(s)) return "cursor";
  if (/(?:gemini|gemma|google)/.test(s)) return "gemini";
  if (/(?:kimi|moonshot|(?:^|[^a-z0-9])k[23](?:$|[^a-z0-9]))/.test(s)) return "kimi";
  if (/deepseek/.test(s)) return "deepseek";
  if (/(?:qwen|qwq)/.test(s)) return "qwen";
  if (/(?:chatglm|zhipu|(?:^|[^a-z0-9])glm(?:$|[^a-z0-9]))/.test(s)) return "glm";
  return null;
}

function matchCodenameFamily(raw: string): ModelFamilyId | null {
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (/(?:^|[^a-z0-9])fable(?:$|[^a-z0-9])/.test(s)) return "claude";
  if (/^auto$/.test(s)) return "cursor";
  if (
    /^(?:(?:orchestrator|worker)\s*)?\(?\s*(?:neon|hydrogen|helium|carbon|argon|atria)(?:[-_ ](?:eap|high|medium|low|xhigh|minimal|thinking))*\s*\)?$/.test(
      s,
    )
  ) {
    return "gemini";
  }
  return null;
}

/**
 * Resolve model visual family using deterministic precedence:
 * 1) explicit family tokens in raw model ID
 * 2) explicit family tokens in display label
 * 3) known internal codenames (Neon/Hydrogen/Argon/Atria/Fable/auto)
 * 4) fallback initial glyph
 */
export function resolveModelFamily(model?: string | null, label?: string | null): ModelFamilyInfo {
  const m = String(model || "");
  const l = String(label || "");
  const id =
    matchExplicitFamily(m) ??
    matchExplicitFamily(l) ??
    matchCodenameFamily(m) ??
    matchCodenameFamily(l) ??
    "fallback";

  const meta = FAMILY_META[id];
  if (id === "fallback") {
    const ch = (l.trim() || m.trim() || "?")[0] || "?";
    return { id, colorVar: meta.colorVar, letter: ch.toUpperCase() };
  }
  return { id, colorVar: meta.colorVar, letter: meta.letter };
}
