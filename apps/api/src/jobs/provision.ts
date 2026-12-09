import { eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { ApiTokenScope, ConsentScope } from '@polygonlabs/primer-api-types';
import { expandBundles, FULL_ACCESS, isConsentScope } from '@polygonlabs/primer-api-types';
import { db } from '../db/client.ts';
import { apiTokens } from '../db/schema.ts';
import { sanitizeLabel } from '../lib/actors.ts';

/** Ensures a principal (person or service account) and optionally one scoped
 *  key exist; safe to repeat. The secret never reaches Primer: the caller
 *  mints it and sends its sha256. */
export interface ProvisionSpec {
  principal:
    | { issuer: string; subject: string; email: string; name: string }
    | { service: string; email: string; name: string };
  key?: {
    sha256: string;
    prefix: string;
    label: string;
    scopes: ConsentScope[] | 'full';
    expiresAt?: string | null;
  };
}

export interface ProvisionResult {
  principalId: string;
  keyId?: string;
  changed: boolean;
}

const trimSlash = (s: string) => s.replace(/\/+$/, '');
const isString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function resolvePrincipal(p: ProvisionSpec['principal']): { id: string; email: string; name: string } {
  if (!isString(p.email) || !isString(p.name)) throw new Error('principal needs email and name');
  if ('service' in p) {
    if (!isString(p.service)) throw new Error('principal.service must be a non-empty string');
    return { id: p.service, email: p.email, name: p.name };
  }
  if (!isString(p.issuer) || !isString(p.subject)) throw new Error('principal needs issuer and subject');
  const expected = process.env.OKTA_ISSUER;
  if (!expected || trimSlash(p.issuer) !== trimSlash(expected)) {
    throw new Error(`issuer ${p.issuer} is not this deployment's OIDC issuer`);
  }
  return { id: p.subject, email: p.email, name: p.name };
}

function resolveKey(k: NonNullable<ProvisionSpec['key']>) {
  if (!/^[0-9a-f]{64}$/.test(k.sha256)) throw new Error('key.sha256 must be 64 lowercase hex characters');
  if (!isString(k.prefix)) throw new Error('key.prefix is required');
  const label = sanitizeLabel(String(k.label ?? ''));
  if (label === '') throw new Error('key.label is required');
  let scopes: ApiTokenScope[];
  if (k.scopes === 'full') scopes = [...FULL_ACCESS];
  else if (Array.isArray(k.scopes) && k.scopes.length > 0 && k.scopes.every(isConsentScope)) scopes = expandBundles(k.scopes);
  else throw new Error("key.scopes must be bundle names or 'full'");
  let expiresAt: Date | null = null;
  if (k.expiresAt) {
    expiresAt = new Date(k.expiresAt);
    if (Number.isNaN(expiresAt.getTime())) throw new Error('key.expiresAt is not a date');
  }
  return { tokenHash: k.sha256, prefix: k.prefix, label, scopes, expiresAt };
}

export async function provision(spec: ProvisionSpec): Promise<ProvisionResult> {
  const principal = resolvePrincipal(spec.principal);
  const key = spec.key ? resolveKey(spec.key) : null;

  return db.transaction(async (tx) => {
    let changed = false;

    const users = (await tx.execute(sql`
      INSERT INTO users (id, email, display_name)
      VALUES (${principal.id}, ${principal.email}, ${principal.name})
      ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, display_name = EXCLUDED.display_name
      WHERE users.email IS DISTINCT FROM EXCLUDED.email OR users.display_name IS DISTINCT FROM EXCLUDED.display_name
      RETURNING id
    `)) as unknown as unknown[];
    if (users.length > 0) changed = true;

    if (!key) return { principalId: principal.id, changed };

    const existing = (await tx.execute(sql`
      SELECT id, user_id AS "userId", name, token_prefix AS "prefix", scopes, expires_at AS "expiresAt", revoked_at AS "revokedAt"
      FROM api_tokens WHERE token_hash = ${key.tokenHash} FOR UPDATE
    `)) as unknown as {
      id: string;
      userId: string;
      name: string;
      prefix: string;
      scopes: string[] | null;
      expiresAt: Date | string | null;
      revokedAt: Date | string | null;
    }[];
    const row = existing[0];

    if (!row) {
      const id = uuidv7();
      await tx.insert(apiTokens).values({
        id,
        userId: principal.id,
        name: key.label,
        tokenHash: key.tokenHash,
        tokenPrefix: key.prefix,
        scopes: key.scopes,
        expiresAt: key.expiresAt,
      });
      return { principalId: principal.id, keyId: id, changed: true };
    }
    if (row.revokedAt !== null) throw new Error('this key was revoked; mint a new one');
    if (row.userId !== principal.id) throw new Error('this key belongs to a different principal');

    const sameScopes = JSON.stringify([...(row.scopes ?? [])].sort()) === JSON.stringify([...key.scopes].sort());
    const sameExpiry = (row.expiresAt === null ? null : new Date(row.expiresAt).getTime()) === (key.expiresAt?.getTime() ?? null);
    if (!(sameScopes && sameExpiry && row.name === key.label)) {
      await tx.update(apiTokens).set({ name: key.label, scopes: key.scopes, expiresAt: key.expiresAt }).where(eq(apiTokens.id, row.id));
      changed = true;
    }
    return { principalId: principal.id, keyId: row.id, changed };
  });
}
