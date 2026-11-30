import type { DocumentMode, PublishFormat } from '@polygonlabs/primer-api-types';

/**
 * The mode a create request asks for. New Markdown documents are live unless
 * the caller asks for immutable, when this server runs live documents
 * (`liveAvailable`: y/hub is configured); without it every document is
 * immutable and asking for live is refused. HTML and plain-text documents are immutable
 * until live HTML text ships, so asking for them live is refused.
 */
export function parseDocumentMode(
  raw: unknown,
  format: PublishFormat,
  liveAvailable: boolean,
): { ok: true; mode: DocumentMode } | { ok: false; message: string } {
  if (raw !== undefined && raw !== null && raw !== '' && raw !== 'live' && raw !== 'immutable') {
    return { ok: false, message: "mode must be 'live' or 'immutable'." };
  }
  const asked = raw === 'live' || raw === 'immutable' ? raw : undefined;
  if (format !== 'markdown') {
    if (asked === 'live') return { ok: false, message: 'Live editing supports Markdown documents for now. Upload this as immutable.' };
    return { ok: true, mode: 'immutable' };
  }
  if (!liveAvailable) {
    if (asked === 'live') return { ok: false, message: 'This server does not run live documents. Upload this as immutable.' };
    return { ok: true, mode: 'immutable' };
  }
  return { ok: true, mode: asked ?? 'live' };
}
