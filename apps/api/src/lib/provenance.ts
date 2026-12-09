import type { ApiTokenScope, Provenance, ProvenanceDTO } from '@polygonlabs/primer-api-types';
import { sanitizeLabel } from './actors.ts';

export function sessionProvenance(userId: string): Provenance {
  return { principal: userId, kind: 'session', authId: null, label: null, agent: null };
}

// The callers also pass the credential's scopes; provenance records none of them.
type Credential = { id: string | null; scopes?: readonly ApiTokenScope[] };

export function keyProvenance(userId: string, key: Credential & { id: string; name: string }): Provenance {
  return { principal: userId, kind: 'api_key', authId: key.id, label: sanitizeLabel(key.name), agent: null };
}

/** `grant.id` is null for an OAuth token minted before grants existed. */
export function grantProvenance(userId: string, grant: Credential & { label: string }): Provenance {
  return { principal: userId, kind: 'oauth_grant', authId: grant.id, label: sanitizeLabel(grant.label), agent: null };
}

/** Writes Primer makes itself (jobs, derived events). */
export function SYSTEM_PROVENANCE(principal: string): Provenance {
  return { principal, kind: 'system', authId: null, label: null, agent: null };
}

export function toProvenanceDTO(p: Provenance): ProvenanceDTO {
  const { principal: _principal, ...dto } = p;
  return dto;
}

/** A stored provenance column on the wire; NULL (a pre-cutover row) stays null. */
export function viaDTO(p: Provenance | null | undefined): ProvenanceDTO | null {
  return p ? toProvenanceDTO(p) : null;
}
