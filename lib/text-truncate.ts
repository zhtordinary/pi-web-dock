/**
 * Split text at user-visible grapheme boundaries.
 *
 * Intl.Segmenter keeps ZWJ emoji, variation selectors, regional-indicator
 * flags, and modifier sequences together. Older runtimes still get a safe
 * code-point fallback, which never cuts a UTF-16 surrogate pair.
 */
export function graphemeSegments(text: string): string[] {
  const Segmenter = (Intl as typeof Intl & {
    Segmenter?: new (locales?: string | string[], options?: { granularity?: string }) => {
      segment(value: string): Iterable<{ segment: string }>;
    };
  }).Segmenter;
  if (typeof Segmenter === "function") {
    try {
      return Array.from(new Segmenter(undefined, { granularity: "grapheme" }).segment(text), ({ segment }) => segment);
    } catch {
      // Some embedded runtimes expose Segmenter but do not implement graphemes.
    }
  }
  return Array.from(text);
}

/** Return the first `max` user-visible graphemes without adding an ellipsis. */
export function takeGraphemes(text: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0) return "";
  const segments = graphemeSegments(text);
  return segments.length <= max ? text : segments.slice(0, Math.floor(max)).join("");
}

/** Return the last `max` user-visible graphemes without adding an ellipsis. */
export function takeLastGraphemes(text: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0) return "";
  const segments = graphemeSegments(text);
  return segments.length <= max ? text : segments.slice(-Math.floor(max)).join("");
}

/**
 * Truncate a user-visible string after at most `max` grapheme clusters. The
 * optional ellipsis is appended after the retained content, matching the
 * conventional `slice(0, max) + ellipsis` display contract.
 */
export function truncateGraphemes(
  text: string,
  max: number,
  options: { ellipsis?: string; trimEnd?: boolean } = {},
): string {
  if (!Number.isFinite(max) || max <= 0) return "";
  const segments = graphemeSegments(text);
  const limit = Math.floor(max);
  if (segments.length <= limit) return text;
  const ellipsis = options.ellipsis ?? "";
  const prefix = segments.slice(0, limit).join("");
  return `${options.trimEnd === false ? prefix : prefix.trimEnd()}${ellipsis}`;
}

/** A descriptive alias for callers whose input is not necessarily emoji text. */
export const safeTruncate = truncateGraphemes;

/** Compatibility alias for code that names the operation by Unicode semantics. */
export const truncateUnicode = truncateGraphemes;
