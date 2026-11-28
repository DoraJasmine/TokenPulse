import React from "react";
import { cn } from "@/lib/utils";

/** Heuristic model-family mark (not tool brand). */
function familyOf(name) {
  const s = String(name || "").toLowerCase();
  if (/gpt|o[13]|codex|openai/.test(s)) return { letter: "G", color: "#10a37f" };
  if (/claude|anthropic|sonnet|opus|haiku/.test(s)) return { letter: "C", color: "#d97757" };
  if (/gemini|google/.test(s)) return { letter: "✦", color: "#8b5cf6" };
  if (/kimi|moonshot|k2|k3/.test(s)) return { letter: "K", color: "#3b82f6" };
  if (/deepseek/.test(s)) return { letter: "D", color: "#4f46e5" };
  if (/qwen|qwq/.test(s)) return { letter: "Q", color: "#6366f1" };
  if (/glm|chatglm/.test(s)) return { letter: "Z", color: "#0ea5e9" };
  if (/auto/.test(s)) return { letter: "A", color: "#64748b" };
  const ch = (String(name || "?").trim()[0] || "?").toUpperCase();
  return { letter: ch, color: "#94a3b8" };
}

export function ModelMark({ model, label, size = 16, className, title }) {
  const { letter, color } = familyOf(label || model);
  return (
    <span
      title={title || label || model}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-[4px] font-semibold text-white",
        className
      )}
      style={{
        width: size,
        height: size,
        fontSize: Math.max(9, Math.round(size * 0.55)),
        background: color,
      }}
      aria-hidden
    >
      {letter}
    </span>
  );
}
