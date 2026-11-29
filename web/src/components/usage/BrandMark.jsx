import React from "react";
import { cn } from "@/lib/utils";

/**
 * Resolve a file under web/public-assets to a site-root or configured base URL.
 * `./...` fails on nested SPA paths like /usage or /quota, so `./` maps to `/`.
 */
export function resolvePublicAssetUrl(rel) {
  if (!rel) return null;
  const base = import.meta.env?.BASE_URL || "./";
  if (base === "./" || base === "." || base === "") return `/${rel}`;
  return `${base.endsWith("/") ? base : `${base}/`}${rel}`;
}

/**
 * Shared brand/tool mark renderer: prefers raster/svg asset, then inline
 * monochrome SVG path, then a tinted monogram fallback with uniform a11y.
 */
export function BrandMark({
  asset,
  path,
  letter = "?",
  color = "currentColor",
  size = 16,
  className,
  monogramClassName = "rounded-[4px]",
  fontScale = 0.55,
  title,
  tooltip,
}) {
  const src = asset ? resolvePublicAssetUrl(asset) : null;
  const tip = tooltip ?? title;
  const hidden = !title;
  const role = title ? "img" : undefined;

  if (src) {
    return (
      <img
        src={src}
        alt=""
        width={size}
        height={size}
        draggable={false}
        className={cn("shrink-0 rounded-[4px] object-contain", className)}
        style={{ width: size, height: size }}
        aria-hidden={hidden}
        role={role}
        title={tip}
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
        fill={color}
        aria-hidden={hidden}
        role={role}
      >
        {tip ? <title>{tip}</title> : null}
        <path d={path} />
      </svg>
    );
  }

  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center justify-center font-semibold text-white",
        monogramClassName,
        className
      )}
      style={{
        width: size,
        height: size,
        fontSize: Math.max(9, Math.round(size * fontScale)),
        background: color === "currentColor" ? "#94a3b8" : color,
      }}
      aria-hidden={hidden}
      role={role}
      title={tip}
    >
      {letter}
    </span>
  );
}
