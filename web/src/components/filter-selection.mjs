/**
 * Selection semantics for filter comboboxes. Pure so they can be unit-tested
 * without a DOM.
 *
 * - Empty selection means "all".
 * - Selecting every option collapses to [] (same meaning as "all").
 */

/** True when the value means "all" (empty, or every option explicitly selected). */
export function isAllSelected(value, optionIds) {
  if (!value?.length) return true;
  if (!optionIds?.length) return false;
  if (value.length !== optionIds.length) return false;
  const set = new Set(value);
  return optionIds.every((id) => set.has(id));
}

/** Toggle one option id; returns the next value array. */
export function toggleSelection(value, id, optionIds) {
  const next = new Set(value || []);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  if (optionIds?.length && next.size === optionIds.length) return [];
  return [...next];
}

/** Trigger label: "all" label, the single option label, or "label · N". */
export function selectionSummary(value, options, allLabel) {
  if (!value?.length) return allLabel;
  if (value.length === 1) {
    const hit = options.find((o) => o.value === value[0]);
    return hit?.label || value[0];
  }
  const short = allLabel.replace(/^全部|^All\s*/i, "").trim() || allLabel;
  return `${short} · ${value.length}`;
}
