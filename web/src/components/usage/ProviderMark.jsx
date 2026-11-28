import React from "react";
import { cn } from "@/lib/utils";

/**
 * 工具图标（按 AI 编码工具区分，不是模型供应商）。
 *
 * 图标 key = tools 注册表 id（kimi-code / codex / cursor …）。
 * 明细表、排行、筛选一律用记录所属工具的图标；不按模型名去换成
 * OpenAI / Anthropic / DeepSeek 等供应商标。
 */

/** 真实产品图标（web/public-assets/tools）。base 为 ./ 时相对路径可用。 */
const TOOL_ASSETS = {
  "kimi-code": "tools/kimi-code.png",
  "qoder-cn": "tools/qoder-cn.png",
  "qoder-cn-cli": "tools/qoder-cn-cli.png",
  "claude-code": "tools/claude-code.svg",
  dsh: "tools/dsh.png",
  cursor: "tools/cursor.png",
  antigravity: "tools/antigravity.png",
};

function toolAssetUrl(tool) {
  const rel = TOOL_ASSETS[tool];
  if (!rel) return null;
  const base = import.meta.env.BASE_URL || "./";
  return `${base.endsWith("/") ? base : `${base}/`}${rel}`;
}

/** 各工具单色 path，viewBox 0 0 24 24（无真实资产时回退）。 */
const TOOL_PATHS = {
  // Kimi Code
  "kimi-code":
    "M21.765.351C22.998.351 24 1.353 24 2.586S22.998 4.82 21.765 4.82h-1.974c-.15 0-.26-.12-.26-.26V2.586A2.237 2.237 0 0 1 21.765.35M9.41 13.388l8.447-8.377c.16-.16.07-.471-.14-.471h-4.55s-.1.02-.14.06l-9.099 9.029c-.14.14-.35.02-.35-.21V4.81c0-.15-.1-.27-.221-.27H.22c-.12 0-.22.12-.22.27v18.57c0 .15.1.27.22.27h3.137c.12 0 .22-.12.22-.27v-3.79c0-.08.03-.16.08-.21l2.826-2.796c.07-.07.16-.08.241-.03l7.546 5.551a8.9 8.9 0 0 0 4.018 1.493c.12.01.23-.11.23-.27V19.76c0-.14-.08-.25-.19-.26a5.8 5.8 0 0 1-2.355-.942l-6.533-4.73c-.14-.09-.15-.32-.03-.441",
  // Codex（产品标）
  codex:
    "M22.282 9.821a6 6 0 0 0-.516-4.91a6.05 6.05 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a6 6 0 0 0-3.998 2.9a6.05 6.05 0 0 0 .743 7.097a5.98 5.98 0 0 0 .51 4.911a6.05 6.05 0 0 0 6.515 2.9A6 6 0 0 0 13.26 24a6.06 6.06 0 0 0 5.772-4.206a6 6 0 0 0 3.997-2.9a6.06 6.06 0 0 0-.747-7.073M13.26 22.43a4.48 4.48 0 0 1-2.876-1.04l.141-.081l4.779-2.758a.8.8 0 0 0 .392-.681v-6.737l2.02 1.168a.07.07 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494M3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085l4.783 2.759a.77.77 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646M2.34 7.896a4.5 4.5 0 0 1 2.366-1.973V11.6a.77.77 0 0 0 .388.677l5.815 3.354l-2.02 1.168a.08.08 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.08.08 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667m2.01-3.023l-.141-.085l-4.774-2.782a.78.78 0 0 0-.785 0L9.409 9.23V6.897a.07.07 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.8.8 0 0 0-.393.681zm1.097-2.365l2.602-1.5l2.607 1.5v2.999l-2.597 1.5l-2.607-1.5Z",
  // Claude Code（产品标）
  "claude-code":
    "M17.304 3.541h-3.672l6.696 16.918H24Zm-10.608 0L0 20.459h3.744l1.37-3.553h7.005l1.369 3.553h3.744L10.536 3.541Zm-.371 10.223L8.616 7.82l2.291 5.945Z",
  // Gemini CLI（sparkle，工具产品标）
  gemini:
    "M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68q.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58a12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68q-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96q2.19.93 3.81 2.55t2.55 3.81",
  // Cursor
  cursor:
    "M11.925 24l10.425-6-10.425-6L1.5 18l10.425 6zm.024-12.95L22.35 5l-10.4-6-10.4 6 10.4 6.05z",
  // Antigravity：工具自有几何标（不用 Google G）
  antigravity:
    "M12 2.5l3.2 5.2h-2.1v6.6h-2.2V7.7H8.8L12 2.5Zm-7.2 14.2a7.4 7.4 0 0 0 14.4 0h-2.15a5.25 5.25 0 0 1-10.1 0H4.8Z",
  // ZCode
  zcode: "M5.2 4.4h13.6v2.6L9.9 16.8h8.9v2.8H5.2v-2.6l8.9-9.8H5.2V4.4Z",
  // QoderCN IDE / CLI 共用尖括号工具标
  "qoder-cn":
    "M8.2 6.2L2.4 12l5.8 5.8 1.7-1.7L5.8 12l4.1-4.1-1.7-1.7Zm7.6 0l-1.7 1.7L18.2 12l-4.1 4.1 1.7 1.7L21.6 12l-5.8-5.8ZM13.4 5.6l-2.6 12.8h2.3L15.7 5.6h-2.3Z",
  "qoder-cn-cli":
    "M8.2 6.2L2.4 12l5.8 5.8 1.7-1.7L5.8 12l4.1-4.1-1.7-1.7Zm7.6 0l-1.7 1.7L18.2 12l-4.1 4.1 1.7 1.7L21.6 12l-5.8-5.8ZM13.4 5.6l-2.6 12.8h2.3L15.7 5.6h-2.3Z",
  // dsh：终端提示符
  dsh: "M3.6 5.2h16.8A1.8 1.8 0 0 1 22.2 7v10a1.8 1.8 0 0 1-1.8 1.8H3.6A1.8 1.8 0 0 1 1.8 17V7A1.8 1.8 0 0 1 3.6 5.2Zm1.4 2.6v1.9l3.4 2.1-3.4 2.1v1.9l5.4-3.4v-.2L5 7.8Zm6.4 8.6h6.6v-1.8h-6.6v1.8Z",
  // Oh My Pi
  omp: "M5.2 6.4h13.6v2.4h-2.1v8.4c0 1.5-.9 2.4-2.4 2.4h-.4v-2.3h.2c.4 0 .6-.2.6-.6V8.8H9.9v9.8H7.5V8.8H5.2V6.4Z",
};

const TOOL_COLORS = {
  "kimi-code": "#00A0E9",
  zcode: "#3B82F6",
  "qoder-cn": "#F59E0B",
  "qoder-cn-cli": "#EAB308",
  codex: "#10A37F",
  "claude-code": "#D97757",
  dsh: "#4D6BFE",
  gemini: "#8E75B2",
  antigravity: "#1A73E8",
  omp: "#D946EF",
  cursor: "#E8710A",
};

function monogramChar(tool, label) {
  const src = String(label || tool || "?").trim();
  return (src[0] || "?").toUpperCase();
}

/**
 * @param {string} [tool] 工具 id（唯一图标依据）
 * @param {string} [model] 保留参数以兼容旧调用，不再参与图标选择
 */
export function ProviderMark({ tool, model: _model, label, color, size = 16, className, title }) {
  const asset = tool ? toolAssetUrl(tool) : null;
  const path = tool ? TOOL_PATHS[tool] : null;
  const fill = color || TOOL_COLORS[tool] || "currentColor";

  if (asset) {
    return (
      <img
        src={asset}
        alt=""
        width={size}
        height={size}
        draggable={false}
        className={cn("shrink-0 rounded-[4px] object-contain", className)}
        style={{ width: size, height: size }}
        aria-hidden={!title}
        title={title}
      />
    );
  }

  if (path) {
    return (
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        className={cn("shrink-0", className)}
        fill={fill}
        aria-hidden={!title}
        role={title ? "img" : undefined}
      >
        {title ? <title>{title}</title> : null}
        <path d={path} />
      </svg>
    );
  }

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-[5px] font-semibold text-white ring-1 ring-black/10 dark:ring-white/15",
        className
      )}
      style={{
        width: size,
        height: size,
        fontSize: Math.max(9, Math.round(size * 0.58)),
        background: fill === "currentColor" ? "#94a3b8" : fill,
      }}
      aria-hidden={!title}
      role={title ? "img" : undefined}
      title={title}
    >
      {monogramChar(tool, label)}
    </span>
  );
}
