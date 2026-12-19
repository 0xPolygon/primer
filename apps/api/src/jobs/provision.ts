import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import type { ApiTokenScope, ConsentScope } from '@polygonlabs/primer-api-types';

import { expandBundles, FULL_ACCESS, isConsentScope } from '@polygonlabs/primer-api-types';

import { refusesFullAccess } from '../auth/serviceAccountRule.ts';
import { db } from '../db/client.ts';
import { apiTokens, users } from '../db/schema.ts';
import { sanitizeLabel } from '../lib/actors.ts';
import { SERVICE_ACCOUNT_ID_PREFIX } from '../routes/serviceAccounts.ts';

/** Ensures a principal and optionally one scoped key exist; safe to repeat.
 *  The principal is always named by its identity-provider issuer and subject;
 *  `serviceAccount: true` also flags it `users.is_service_account`, and
 *  no single key of a service account holds full access (D11). The secret never reaches
 *  Primer: the caller mints it and sends its sha256. Provision only names
 *  principals it created itself: any other existing id (a person who signed
 *  in, the seeded service row) is refused, and a principal it made is never
 *  changed: the spec must repeat its form, email and name. */
export interface ProvisionSpec {
  principal: { issuer: string; subject: string; email: string; name: string; serviceAccount?: boolean };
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

type PrincipalForm = 'person' | 'service';

function resolvePrincipal(p: ProvisionSpec['principal']): { id: string; email: string; name: string; form: PrincipalForm } {
  if (!isString(p.email) || !isString(p.name)) throw new Error('principal needs email and name');
  if (p.serviceAccount !== undefined && typeof p.serviceAccount !== 'boolean') {
    throw new Error('principal.serviceAccount must be true or false');
  }
  if (!isString(p.issuer) || !isString(p.subject)) throw new Error('principal needs issuer and subject');
  // That id space is the admin-created accounts that cannot sign in; see cannotSignIn.
  if (p.subject.startsWith(SERVICE_ACCOUNT_ID_PREFIX)) {
    throw new Error(`subject ${p.subject} is in the service-account id space (it starts with "${SERVICE_ACCOUNT_ID_PREFIX}")`);
  }
  const expected = process.env.OKTA_ISSUER;
  if (!expected || trimSlash(p.issuer) !== trimSlash(expected)) {
    throw new Error(`issuer ${p.issuer} is not this deployment's OIDC issuer`);
  }
  return { id: p.subject, email: p.email, name: p.name, form: p.serviceAccount ? 'service' : 'person' };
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

    const inserted = await tx
      .insert(users)
      .values({
        id: principal.id,
        email: principal.email,
        displayName: principal.name,
        provisionedAs: principal.form,
        isServiceAccount: principal.form === 'service',
      })
      .onConflictDoNothing()
      .returning({ id: users.id });
    if (inserted.length > 0) changed = true;
    else {
      const [person] = await tx.select().from(users).where(eq(users.id, principal.id));
      if (!person) {
        throw new Error(`${principal.id} conflicted on insert but no account with that id could be read`);
      }
      if (person.provisionedAs !== principal.form) {
        throw new Error(`${principal.id} is an existing account provision did not create as a ${principal.form}: provision never names one`);
      }
      if (person.email !== principal.email || person.displayName !== principal.name) {
        throw new Error(`${principal.id} was provisioned with another email or name: provision never changes them`);
      }
    }

    if (!key) return { principalId: principal.id, changed };

    // Read from the row, not the spec: a principal made as a person that was
    // flagged afterwards is a service account too (D11). Throwing rolls back
    // the principal this call just made.
    if (await refusesFullAccess(principal.id, key.scopes, tx)) {
      throw new Error('a service account cannot hold full access; list fewer scopes');
    }

    // eslint-disable-next-line polygon/no-double-type-assertion -- database query results are untyped until the typed data layer lands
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

export interface KeyListing {
  id: string;
  label: string;
  prefix: string;
  scopes: string[];
  expiresAt: string | null;
  revokedAt: string | null;
}

export async function listKeys(principalId: string): Promise<KeyListing[]> {
  const rows = await db.select().from(apiTokens).where(eq(apiTokens.userId, principalId)).orderBy(asc(apiTokens.createdAt));
  return rows.map((r) => ({
    id: r.id,
    label: r.name,
    prefix: r.tokenPrefix,
    scopes: r.scopes ?? [],
    expiresAt: r.expiresAt?.toISOString() ?? null,
    revokedAt: r.revokedAt?.toISOString() ?? null,
  }));
}

/** Revokes one key by id; revoking an already revoked key changes nothing. */
export async function revokeKey(keyId: string): Promise<{ keyId: string; changed: boolean }> {
  const revoked = await db
    .update(apiTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiTokens.id, keyId), isNull(apiTokens.revokedAt)))
    .returning({ id: apiTokens.id });
  if (revoked.length > 0) return { keyId, changed: true };
  const [row] = await db.select({ id: apiTokens.id }).from(apiTokens).where(eq(apiTokens.id, keyId));
  if (!row) throw new Error(`no key ${keyId}`);
  return { keyId, changed: false };
}
