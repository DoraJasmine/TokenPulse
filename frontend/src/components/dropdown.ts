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

export function dropdownTransformOrigin(
  trigger: Pick<DOMRect, "left" | "right">,
  menuLeft: number,
  menuWidth: number,
  upward: boolean,
  align: "left" | "right" | "dialog" = "left",
): string {
  const anchorEdge =
    align === "right"
      ? trigger.right
      : align === "dialog"
        ? (trigger.left + trigger.right) / 2
        : trigger.left;
  const x = Math.round(Math.max(0, Math.min(menuWidth, anchorEdge - menuLeft)));
  return `${x}px ${upward ? "100%" : "0%"}`;
}

export interface TreeNodeLike {
  parentNode: TreeNodeLike | null;
}

/**
 * Checks whether `target` belongs to a menu's logical subtree, following portal
 * owner edges (`menu -> owning container`) so nested portaled dropdowns inside
 * dialog popovers (e.g. FilterDropdown inside "More filters") do not dismiss
 * their parent popover on focus or pointer interaction.
 */
export function isWithinMenuTree<T extends TreeNodeLike>(
  target: T | null,
  rootContainer: T,
  rootMenu: T,
  owners: WeakMap<T, T>,
): boolean {
  let node: T | null = target;
  const visited = new Set<T>();
  while (node && !visited.has(node)) {
    visited.add(node);
    if (node === rootContainer || node === rootMenu) return true;
    const owner = owners.get(node);
    if (owner) {
      node = owner;
      continue;
    }
    node = node.parentNode as T | null;
  }
  return false;
}
