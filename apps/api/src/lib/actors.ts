export const MAX_LABEL_LENGTH = 64;

/**
 * Normalises an untrusted label (grant and key labels, client names, agent
 * labels): drops control and formatting characters (bidi overrides, lone surrogates,
 * zero-width), collapses whitespace, caps the length at MAX_LABEL_LENGTH code
 * points, so a cut never splits a surrogate pair (a lone surrogate is not
 * valid JSON text, and would fail every write that records the label). Callers
 * still escape it wherever it is rendered.
 */
export function sanitizeLabel(raw: string): string {
  const clean = raw
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(clean).slice(0, MAX_LABEL_LENGTH).join('').trim();
}
