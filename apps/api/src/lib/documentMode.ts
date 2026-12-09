import type { DocumentMode, PublishFormat } from '@polygonlabs/primer-api-types';

/**
 * The mode a create request asks for. Markdown and HTML documents may be live
 * when this server runs live documents (`liveAvailable`: y/hub is configured);
 * without it every document is immutable and asking for live is refused. A
 * live HTML document is a page whose text people edit in place (page/).
 * Plain-text documents are always immutable. An omitted mode is immutable, as
 * existing REST and stdio clients expect, unless the caller defaults to live
 * (`liveByDefault`: hosted MCP).
 */
export function parseDocumentMode(
  raw: unknown,
  format: PublishFormat,
  liveAvailable: boolean,
  liveByDefault = false,
): { ok: true; mode: DocumentMode } | { ok: false; message: string } {
  if (raw !== undefined && raw !== null && raw !== '' && raw !== 'live' && raw !== 'immutable') {
    return { ok: false, message: "mode must be 'live' or 'immutable'." };
  }
  const asked = raw === 'live' || raw === 'immutable' ? raw : undefined;
  if (format === 'text') {
    if (asked === 'live') return { ok: false, message: 'Live editing supports Markdown and HTML documents. Upload this as immutable.' };
    return { ok: true, mode: 'immutable' };
  }
  if (!liveAvailable) {
    if (asked === 'live') return { ok: false, message: 'This server does not run live documents. Upload this as immutable.' };
    return { ok: true, mode: 'immutable' };
  }
  return { ok: true, mode: asked ?? (liveByDefault ? 'live' : 'immutable') };
}
