import type { DocumentMode, PublishFormat } from '@polygonlabs/primer-api-types';

/**
 * The mode a create request asks for. A request that omits it gets an
 * immutable document, so API clients that predate live documents keep
 * documents they can add versions to; the web UI and hosted agents ask for
 * live explicitly. Live needs Markdown and a server that runs live documents
 * (`liveAvailable`: y/hub is configured); otherwise asking for it is refused.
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
  return { ok: true, mode: asked ?? 'immutable' };
}
