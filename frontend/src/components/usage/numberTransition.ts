export interface DigitSlot {
  prev: string;
  next: string;
  changed: boolean;
  isDigit: boolean;
  /** Right-to-left stagger index among changed digit slots (0 = rightmost changed digit). */
  delayIndex: number;
}

export type NumberTransitionPlan =
  | { kind: "none" }
  | {
      kind: "digits";
      dir: "up" | "down";
      prefix: string;
      suffix: string;
      slots: DigitSlot[];
      maxDelayIndex: number;
    }
  | {
      kind: "morph";
      dir: "up" | "down";
      prev: string;
      next: string;
    };

export const DIGIT_DURATION_MS = 320;
export const DIGIT_STAGGER_MS = 22;
export const MORPH_DURATION_MS = 300;
const MAX_STAGGER_STEPS = 4;
const NUMERIC_PARTS_RE = /^([^0-9]*)([0-9][0-9.,]*)([^0-9]*)$/;
const DIGIT_RE = /^[0-9]$/;

/**
 * Classifies how a formatted KPI string should transition from `prevFormatted` to `nextFormatted`:
 * - Identical strings -> no-op.
 * - Matching prefix, suffix, length, and separator positions -> per-digit directional slide
 *   (only changed digits roll; unchanged digits, currency symbols, separators, and units stay still).
 * - Format/unit/length change (e.g. `980` -> `12.4K`, `¥9.50` -> `$1.42`, `—` -> `4.2K`) -> blur morph.
 */
export function classifyNumberTransition(
  prevFormatted: string,
  nextFormatted: string,
  prevValue?: number | null,
  nextValue?: number | null,
): NumberTransitionPlan {
  if (prevFormatted === nextFormatted) {
    return { kind: "none" };
  }

  const dir: "up" | "down" =
    typeof prevValue === "number" &&
    typeof nextValue === "number" &&
    Number.isFinite(prevValue) &&
    Number.isFinite(nextValue) &&
    prevValue !== nextValue
      ? nextValue > prevValue
        ? "up"
        : "down"
      : "up";

  const prevMatch = NUMERIC_PARTS_RE.exec(prevFormatted);
  const nextMatch = NUMERIC_PARTS_RE.exec(nextFormatted);

  if (prevMatch && nextMatch) {
    const [, prevPrefix, prevBody, prevSuffix] = prevMatch;
    const [, nextPrefix, nextBody, nextSuffix] = nextMatch;

    if (
      prevPrefix === nextPrefix &&
      prevSuffix === nextSuffix &&
      prevBody!.length === nextBody!.length
    ) {
      const prevChars = Array.from(prevBody!);
      const nextChars = Array.from(nextBody!);
      let separatorsAligned = true;

      for (let i = 0; i < prevChars.length; i++) {
        const pDigit = DIGIT_RE.test(prevChars[i]!);
        const nDigit = DIGIT_RE.test(nextChars[i]!);
        if (pDigit !== nDigit || (!pDigit && prevChars[i] !== nextChars[i])) {
          separatorsAligned = false;
          break;
        }
      }

      if (separatorsAligned) {
        const slots: DigitSlot[] = new Array<DigitSlot>(prevChars.length);
        let changedRank = 0;
        let maxDelayIndex = 0;

        for (let i = prevChars.length - 1; i >= 0; i--) {
          const prevChar = prevChars[i]!;
          const nextChar = nextChars[i]!;
          const isDigit = DIGIT_RE.test(nextChar);
          const changed = isDigit && prevChar !== nextChar;
          const delayIndex = changed ? Math.min(changedRank++, MAX_STAGGER_STEPS) : 0;
          if (changed && delayIndex > maxDelayIndex) maxDelayIndex = delayIndex;
          slots[i] = { prev: prevChar, next: nextChar, changed, isDigit, delayIndex };
        }

        if (changedRank > 0) {
          return {
            kind: "digits",
            dir,
            prefix: nextPrefix!,
            suffix: nextSuffix!,
            slots,
            maxDelayIndex,
          };
        }
      }
    }
  }

  return {
    kind: "morph",
    dir,
    prev: prevFormatted,
    next: nextFormatted,
  };
}
