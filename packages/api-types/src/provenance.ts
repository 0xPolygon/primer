import type { ProvenanceDTO } from './schemas/responses.js';

/**
 * How a write was made: by the principal in a browser session, or through one
 * of their authorizations (an API key or an OAuth grant), optionally naming the
 * acting agent. Recorded with every write and copied at write time, so history
 * survives renames and revocation. On the wire the principal is dropped: see
 * `ProvenanceDTO` (schemas/responses.ts), whose fields this extends.
 */
export type Provenance = ProvenanceDTO & {
  principal: string;
};
