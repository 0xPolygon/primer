import type { Provenance, ProvenanceDTO } from '@polygonlabs/primer-api-types';

import { sanitizeLabel } from './actors.ts';

export function sessionProvenance(userId: string): Provenance {
  return { principal: userId, kind: 'session', authId: null, label: null, agent: null };
}

export function keyProvenance(userId: string, key: { id: string; name: string }): Provenance {
  return { principal: userId, kind: 'api_key', authId: key.id, label: sanitizeLabel(key.name), agent: null };
}

export function grantProvenance(userId: string, grant: { id: string | null; label: string }): Provenance {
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
