import type { Database } from '@primer/db';

import { v7 as uuidv7 } from 'uuid';
import { z } from 'zod';

import type { ApiTokenScope } from '@polygonlabs/primer-api-types';

import { CONSENT_SCOPES, expandBundles, FULL_ACCESS, isFullAccess } from '@polygonlabs/primer-api-types';

import { sanitizeLabel } from '../lib/actors.ts';
import { SERVICE_ACCOUNT_ID_PREFIX } from '../routes/serviceAccounts.ts';

/** Ensures a principal and optionally one scoped key exist; safe to repeat.
 *  The principal is always named by its identity-provider issuer and subject;
 *  `serviceAccount: true` also flags it `users.is_service_account`, and
 *  no single key of a service account holds full access (D11). The secret never reaches
 *  Primer: the caller mints it and sends its sha256. Provision only names
 *  principals it created itself: any other existing id (a person who signed
 *  in, the seeded service row) is refused, and a principal it made is never
 *  changed: the spec must repeat its form, email and name. Unknown keys in a
 *  spec are stripped. */
export const ProvisionSpec = z.object({
  principal: z.object({
    issuer: z.string().min(1),
    subject: z.string().min(1),
    email: z.string().min(1),
    name: z.string().min(1),
    serviceAccount: z.boolean().optional(),
  }),
  key: z
    .object({
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      prefix: z.string().min(1),
      label: z.string(),
      scopes: z.union([z.literal('full'), z.array(z.enum(CONSENT_SCOPES)).min(1)]),
      expiresAt: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});

export type ProvisionSpec = z.infer<typeof ProvisionSpec>;

// A spec that does not parse is refused with one message: that of the first
// failing check, in the order provision has always checked a spec. A problem
// is placed by its path, cut to two levels (`key.scopes.0` is `key.scopes`).
const SHAPE_REFUSALS: [fields: string[], message: string][] = [
  [['', 'principal', 'principal.email', 'principal.name'], 'principal needs email and name'],
  [['principal.serviceAccount'], 'principal.serviceAccount must be true or false'],
  [['principal.issuer', 'principal.subject'], 'principal needs issuer and subject'],
  [['key', 'key.sha256'], 'key.sha256 must be 64 lowercase hex characters'],
  [['key.prefix'], 'key.prefix is required'],
  [['key.label'], 'key.label is required'],
  [['key.scopes'], "key.scopes must be bundle names or 'full'"],
  [['key.expiresAt'], 'key.expiresAt is not a date'],
];

function parseSpec(input: unknown): ProvisionSpec {
  const parsed = ProvisionSpec.safeParse(input);
  if (parsed.success) return parsed.data;
  const failed = new Set(parsed.error.issues.map((issue) => issue.path.slice(0, 2).map(String).join('.')));
  const refusal = SHAPE_REFUSALS.find(([fields]) => fields.some((field) => failed.has(field)));
  throw new Error(refusal ? refusal[1] : 'the spec is not a provision spec');
}

export interface ProvisionResult {
  principalId: string;
  keyId?: string;
  changed: boolean;
}

const trimSlash = (s: string) => s.replace(/\/+$/, '');

type PrincipalForm = 'person' | 'service';

function resolvePrincipal(p: ProvisionSpec['principal']): { id: string; email: string; name: string; form: PrincipalForm } {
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
  const label = sanitizeLabel(k.label);
  if (label === '') throw new Error('key.label is required');
  const scopes: ApiTokenScope[] = k.scopes === 'full' ? [...FULL_ACCESS] : expandBundles(k.scopes);
  let expiresAt: Date | null = null;
  if (k.expiresAt) {
    expiresAt = new Date(k.expiresAt);
    if (Number.isNaN(expiresAt.getTime())) throw new Error('key.expiresAt is not a date');
  }
  return { tokenHash: k.sha256, prefix: k.prefix, label, scopes, expiresAt };
}

export async function provision(provisioning: Database['provisioning'], input: unknown): Promise<ProvisionResult> {
  const spec = parseSpec(input);
  const principal = resolvePrincipal(spec.principal);
  const key = spec.key ? resolveKey(spec.key) : null;

  // The no-full-access rule (auth/serviceAccountRule.ts): ensure reads the
  // flag from the row inside its own transaction when the key is full access.
  const outcome = await provisioning.ensure({
    principal,
    key: key ? { ...key, id: uuidv7(), fullAccess: isFullAccess(key.scopes) } : null,
  });
  switch (outcome.status) {
    case 'ok':
      return outcome.keyId === null
        ? { principalId: outcome.principalId, changed: outcome.changed }
        : { principalId: outcome.principalId, keyId: outcome.keyId, changed: outcome.changed };
    case 'conflict_unreadable':
      throw new Error(`${principal.id} conflicted on insert but no account with that id could be read`);
    case 'not_provisioned_as_form':
      throw new Error(`${principal.id} is an existing account provision did not create as a ${principal.form}: provision never names one`);
    case 'identity_changed':
      throw new Error(`${principal.id} was provisioned with another email or name: provision never changes them`);
    case 'service_account_full_access':
      throw new Error('a service account cannot hold full access; list fewer scopes');
    case 'key_revoked':
      throw new Error('this key was revoked; mint a new one');
    case 'key_of_other_principal':
      throw new Error('this key belongs to a different principal');
  }
}

export interface KeyListing {
  id: string;
  label: string;
  prefix: string;
  scopes: string[];
  expiresAt: string | null;
  revokedAt: string | null;
}

export async function listKeys(apiTokens: Database['apiTokens'], principalId: string): Promise<KeyListing[]> {
  const rows = await apiTokens.listForPrincipal({ principalId });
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
export async function revokeKey(apiTokens: Database['apiTokens'], keyId: string): Promise<{ keyId: string; changed: boolean }> {
  const outcome = await apiTokens.revokeKey({ keyId, revokedAt: new Date() });
  if (outcome === 'not_found') throw new Error(`no key ${keyId}`);
  return { keyId, changed: outcome === 'revoked' };
}
