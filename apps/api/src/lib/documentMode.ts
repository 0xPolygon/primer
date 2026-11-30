import type { DocumentMode } from '@polygonlabs/primer-api-types';

/**
 * The mode a create request asks for. New documents, Markdown and HTML, are
 * live unless the caller asks for immutable (a live HTML document is a page
 * whose text people edit in place).
 */
export function parseDocumentMode(raw: unknown): { ok: true; mode: DocumentMode } | { ok: false; message: string } {
  if (raw !== undefined && raw !== null && raw !== '' && raw !== 'live' && raw !== 'immutable') {
    return { ok: false, message: "mode must be 'live' or 'immutable'." };
  }
  return { ok: true, mode: raw === 'immutable' ? 'immutable' : 'live' };
}
