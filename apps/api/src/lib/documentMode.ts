import type { DocumentMode } from '@polygonlabs/primer-api-types';

/**
 * The mode a create request asks for. New Markdown documents are live unless
 * the caller asks for immutable. HTML documents are immutable until live HTML
 * text ships, so asking for live HTML is refused. `null` means the request
 * names something that is not a mode.
 */
export function parseDocumentMode(
  raw: unknown,
  format: 'markdown' | 'html',
): { ok: true; mode: DocumentMode } | { ok: false; message: string } {
  if (raw !== undefined && raw !== null && raw !== '' && raw !== 'live' && raw !== 'immutable') {
    return { ok: false, message: "mode must be 'live' or 'immutable'." };
  }
  const asked = raw === 'live' || raw === 'immutable' ? raw : undefined;
  if (format === 'html') {
    if (asked === 'live') return { ok: false, message: 'Live editing supports Markdown documents for now. Upload HTML as immutable.' };
    return { ok: true, mode: 'immutable' };
  }
  return { ok: true, mode: asked ?? 'live' };
}
