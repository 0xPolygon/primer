/**
 * How a write was made: by the principal in a browser session, or through one
 * of their authorizations (an API key or an OAuth grant), optionally naming the
 * acting agent. Recorded with every write and copied at write time, so history
 * survives renames and revocation.
 */
export type ProvenanceKind = 'session' | 'api_key' | 'oauth_grant' | 'system';

export interface Provenance {
  principal: string;
  kind: ProvenanceKind;
  /** api_tokens.id or the OAuth grant's id; null for sessions, system writes
   *  and OAuth tokens minted before grants existed. */
  authId: string | null;
  /** The authorization's label at write time. */
  label: string | null;
  /** The agent named by the `Primer-Agent` header; display only. */
  agent: { id: string; label: string } | null;
  /** A session write, or one through an authorization holding `decide`. */
  ownAct: boolean;
}

/** Provenance on the wire. `null` where a DTO carries it means the row was
 *  written before provenance was recorded. */
export type ProvenanceDTO = Omit<Provenance, 'principal'>;
