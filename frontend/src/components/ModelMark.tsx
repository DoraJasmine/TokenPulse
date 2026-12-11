const MODEL_PATHS: Record<string, string> = {
  openai:
    "M22.282 9.821a6 6 0 0 0-.516-4.91a6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9a6.05 6.05 0 0 0 .743 7.097a5.98 5.98 0 0 0 .51 4.911a6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206a6 6 0 0 0 3.997-2.9a6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081l4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085l4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354l-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023l-.141-.085l-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365l2.602-1.5l2.607 1.5v2.999l-2.597 1.5l-2.607-1.5Z",
  anthropic:
    "M17.304 3.541h-3.672l6.696 16.918H24Zm-10.608 0L0 20.459h3.744l1.37-3.553h7.005l1.369 3.553h3.744L10.536 3.541Zm-.371 10.223L8.616 7.82l2.291 5.945Z",
  gemini:
    "M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68q.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58a12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68q-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96q2.19.93 3.81 2.55t2.55 3.81",
  cursor:
    "M11.925 24l10.425-6-10.425-6L1.5 18l10.425 6zm.024-12.95L22.35 5l-10.4-6-10.4 6 10.4 6.05z",
  grok:
    "M12 2.2a9.8 9.8 0 1 0 6.93 16.73l-1.72-1.72A7.36 7.36 0 1 1 18.6 9.3l-7.1 7.1 1.72 1.72L21.8 9.54A9.8 9.8 0 0 0 12 2.2Z",
};

interface ModelFamily {
  color: string;
  asset?: string;
  path?: string;
  letter?: string;
}

function familyOf(name: string): ModelFamily {
  const s = String(name || "").toLowerCase();
  if (/claude|anthropic|sonnet|opus|haiku|fable/.test(s)) {
    return { color: "#D97757", asset: "/tool-claude.svg", path: MODEL_PATHS.anthropic };
  }
  if (/gpt|o[134]|codex|openai|davinci|chatgpt/.test(s)) {
    return { color: "#10A37F", path: MODEL_PATHS.openai };
  }
  if (/\bgrok\b|grok[-_ ]?(?:\d|code)/.test(s)) {
    return { color: "#E8710A", path: MODEL_PATHS.grok };
  }
  if (/composer|^auto$|cursor|grok[-_ ]?build/.test(s)) {
    return { color: "#E8710A", asset: "/tools/cursor.png", path: MODEL_PATHS.cursor };
  }
  if (/gemini|argon|atria|neon|hydrogen|google|gemma/.test(s)) {
    return { color: "#8E75B2", path: MODEL_PATHS.gemini };
  }
  if (/kimi|moonshot|\bk2\b|\bk3\b/.test(s)) {
    return { color: "#00A0E9", asset: "/tool-kimi.svg" };
  }
  if (/deepseek/.test(s)) {
    return { color: "#4F46E5", asset: "/tool-deepseek.svg" };
  }
  if (/qwen|qwq/.test(s)) {
    return { color: "#6366F1", letter: "Q" };
  }
  if (/glm|chatglm|zhipu/.test(s)) {
    return { color: "#0EA5E9", letter: "Z" };
  }
  return { color: "#94A3B8", letter: (String(name || "?").trim()[0] || "?").toUpperCase() };
}

export function ModelMark({
  model,
  label,
  size = 15,
  className = "",
}: {
  model: string;
  label?: string;
  size?: number;
  className?: string;
}) {
  const fam = familyOf(label || model);
  const tip = label || model;

  if (fam.asset) {
    return (
      <img
        src={fam.asset}
        alt=""
        width={size}
        height={size}
        draggable={false}
        className={`shrink-0 rounded-[4px] object-contain ${className}`}
        style={{ width: size, height: size }}
        title={tip}
        aria-hidden
      />
    );
  }

  if (fam.path) {
    return (
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        className={`shrink-0 ${className}`}
        fill={fam.color}
        aria-hidden
      >
        <title>{tip}</title>
        <path d={fam.path} />
      </svg>
    );
  }

  return (
    <span
      title={tip}
      className={`inline-flex shrink-0 items-center justify-center rounded-[4px] font-semibold text-white ${className}`}
      style={{
        width: size,
        height: size,
        fontSize: Math.max(9, Math.round(size * 0.55)),
        backgroundColor: fam.color,
      }}
      aria-hidden
    >
      {fam.letter || "?"}
    </span>
  );
}
