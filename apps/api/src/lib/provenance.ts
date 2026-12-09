import type { ApiTokenScope, Provenance, ProvenanceDTO } from '@polygonlabs/primer-api-types';

export const MAX_LABEL_LENGTH = 64;

/**
 * Normalises an untrusted label (grant and key labels, client names, agent
 * labels): drops control, format and bidi characters, collapses whitespace,
 * caps the length. Callers still escape it wherever it is rendered.
 */
export function sanitizeLabel(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/\p{Cf}/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LABEL_LENGTH)
    .trim();
}

export function sessionProvenance(userId: string): Provenance {
  return { principal: userId, kind: 'session', authId: null, label: null, agent: null, ownAct: true };
}

export function keyProvenance(
  userId: string,
  key: { id: string; name: string; scopes: readonly ApiTokenScope[] },
): Provenance {
  return {
    principal: userId,
    kind: 'api_key',
    authId: key.id,
    label: sanitizeLabel(key.name),
    agent: null,
    ownAct: key.scopes.includes('decide'),
  };
}

/** `grant.id` is null for an OAuth token minted before grants existed. */
export function grantProvenance(
  userId: string,
  grant: { id: string | null; label: string; scopes: readonly ApiTokenScope[] },
): Provenance {
  return {
    principal: userId,
    kind: 'oauth_grant',
    authId: grant.id,
    label: sanitizeLabel(grant.label),
    agent: null,
    ownAct: grant.scopes.includes('decide'),
  };
}

/** Writes Primer makes itself (jobs, derived events). */
export function SYSTEM_PROVENANCE(principal: string): Provenance {
  return { principal, kind: 'system', authId: null, label: null, agent: null, ownAct: false };
}

/** "Is this the person's own act?" (D8). */
export function isOwnAct(p: Provenance | ProvenanceDTO | null): boolean {
  return p?.ownAct === true;
}

export function toProvenanceDTO(p: Provenance): ProvenanceDTO {
  const { principal: _principal, ...dto } = p;
  return dto;
}

/**
 * How a write's author is shown: "Mudit", "Mudit via AidenHQ", or
 * "Researcher (via Mudit, AidenHQ)". Plain text: escape it where rendered.
 */
export function actorLabel(displayName: string, p: Provenance | ProvenanceDTO | null): string {
  if (!p || p.kind === 'session' || p.kind === 'system') return displayName;
  const label = p.label || (p.kind === 'api_key' ? 'API key' : 'an app');
  if (p.agent) return `${p.agent.label} (via ${displayName}, ${label})`;
  return `${displayName} via ${label}`;
}
