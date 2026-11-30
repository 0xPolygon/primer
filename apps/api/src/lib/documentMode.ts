import type { DocumentMode } from '@polygonlabs/primer-api-types';

/** New documents are live unless the caller asks for immutable. */
export const DEFAULT_DOCUMENT_MODE: DocumentMode = 'live';

/** The mode a create request asks for: the default when it names none, null
 *  when it names something that is not a mode. */
export function parseDocumentMode(raw: unknown): DocumentMode | null {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_DOCUMENT_MODE;
  return raw === 'live' || raw === 'immutable' ? raw : null;
}
