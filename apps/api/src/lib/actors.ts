export const MAX_LABEL_LENGTH = 64;

/**
 * Normalises an untrusted label (grant and key labels, client names, agent
 * labels): drops control and formatting characters (bidi overrides,
 * zero-width), collapses whitespace, caps the length. Callers still escape it
 * wherever it is rendered.
 */
export function sanitizeLabel(raw: string): string {
  return raw
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LABEL_LENGTH)
    .trim();
}
