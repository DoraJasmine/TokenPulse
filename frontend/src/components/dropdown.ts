export function coversOptions(optionIds: ReadonlySet<string>, selected: ReadonlySet<string>) {
  if (selected.size === 0) return true;
  if (optionIds.size === 0) return false;
  for (const id of optionIds) {
    if (!selected.has(id)) return false;
  }
  return true;
}

export function toggleOption(optionIds: ReadonlySet<string>, selected: ReadonlySet<string>, id: string) {
  const next = new Set([...selected].filter((key) => optionIds.has(key)));
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return coversOptions(optionIds, next) ? [] : [...next];
}

export function activeOption<T extends { value: string }>(options: T[], value: string, placeholder?: string) {
  return options.find((option) => option.value === value) ?? (placeholder == null ? options[0] : undefined);
}

type Bounds = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

export function dropdownSpace(trigger: Bounds, bounds: Bounds) {
  const left = bounds.left + 8;
  const right = bounds.right - 8;
  const available = Math.max(0, right - left);
  return {
    left,
    right,
    available,
    minWidth: Math.min(available, trigger.right - trigger.left),
    above: Math.max(0, trigger.top - bounds.top - 12),
    below: Math.max(0, bounds.bottom - trigger.bottom - 12),
  };
}

export function dropdownPosition(
  space: ReturnType<typeof dropdownSpace>,
  width: number,
  height: number,
  anchor: number,
) {
  const upward = height > space.below && space.above > space.below;
  return {
    left: Math.max(space.left, Math.min(anchor, space.right - width)),
    upward,
    maxHeight: upward ? space.above : space.below,
  };
}
