import { eq } from 'drizzle-orm';

import type { DatabaseInternals } from './internal.ts';

import { apiTokens, users } from './schema.ts';

/** The principal a provision spec names, resolved by the caller. */
export interface ProvisionPrincipal {
  id: string;
  email: string;
  name: string;
  form: 'person' | 'service';
}

/** The key a provision spec names, resolved by the caller. `id` is used only
 *  when no key has the hash yet; `fullAccess` says whether the scopes add up
 *  to full access. */
export interface ProvisionKey {
  id: string;
  tokenHash: string;
  prefix: string;
  label: string;
  scopes: string[];
  expiresAt: Date | null;
  fullAccess: boolean;
}

/** Why ensure wrote nothing; every refusal rolls back the whole call. */
export type ProvisionRefusal =
  | 'conflict_unreadable'
  | 'not_provisioned_as_form'
  | 'identity_changed'
  | 'service_account_full_access'
  | 'key_revoked'
  | 'key_of_other_principal';

export type ProvisionOutcome =
  | { status: 'ok'; principalId: string; keyId: string | null; changed: boolean }
  | { status: ProvisionRefusal };

export interface ProvisioningModule {
  /**
   * In ONE transaction: makes the principal unless it exists (an existing
   * one must have been made by provision as the same form, with the same
   * email and name), then, when a key is given, makes the key or brings its
   * name, scopes and expiry up to date. The key row is read FOR UPDATE by
   * its hash. A service account (read from the row) may not hold a
   * full-access key. A refusal rolls back everything the call wrote.
   */
  ensure(params: { principal: ProvisionPrincipal; key: ProvisionKey | null }): Promise<ProvisionOutcome>;
}

/** Thrown inside the transaction so it rolls back; never leaves the module. */
class Refused extends Error {
  readonly refusal: ProvisionRefusal;
  constructor(refusal: ProvisionRefusal) {
    super(refusal);
    this.refusal = refusal;
  }
}

export function createProvisioningModule({ db }: DatabaseInternals): ProvisioningModule {
  return {
    async ensure({ principal, key }) {
      try {
        return await db.transaction(async (tx): Promise<ProvisionOutcome> => {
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
            const [person] = await tx
              .select({ provisionedAs: users.provisionedAs, email: users.email, displayName: users.displayName })
              .from(users)
              .where(eq(users.id, principal.id));
            if (!person) throw new Refused('conflict_unreadable');
            if (person.provisionedAs !== principal.form) throw new Refused('not_provisioned_as_form');
            if (person.email !== principal.email || person.displayName !== principal.name) {
              throw new Refused('identity_changed');
            }
          }

          if (!key) return { status: 'ok', principalId: principal.id, keyId: null, changed };

          // Read from the row, not the spec: a principal made as a person that was
          // flagged afterwards is a service account too (D11). Refusing rolls back
          // the principal this call just made.
          if (key.fullAccess) {
            const [flag] = await tx
              .select({ isServiceAccount: users.isServiceAccount })
              .from(users)
              .where(eq(users.id, principal.id))
              .limit(1);
            if (flag?.isServiceAccount === true) throw new Refused('service_account_full_access');
          }

          const [row] = await tx
            .select({
              id: apiTokens.id,
              userId: apiTokens.userId,
              name: apiTokens.name,
              scopes: apiTokens.scopes,
              expiresAt: apiTokens.expiresAt,
              revokedAt: apiTokens.revokedAt,
            })
            .from(apiTokens)
            .where(eq(apiTokens.tokenHash, key.tokenHash))
            .for('update');

          if (!row) {
            await tx.insert(apiTokens).values({
              id: key.id,
              userId: principal.id,
              name: key.label,
              tokenHash: key.tokenHash,
              tokenPrefix: key.prefix,
              scopes: key.scopes,
              expiresAt: key.expiresAt,
            });
            return { status: 'ok', principalId: principal.id, keyId: key.id, changed: true };
          }
          if (row.revokedAt !== null) throw new Refused('key_revoked');
          if (row.userId !== principal.id) throw new Refused('key_of_other_principal');

          const sameScopes = JSON.stringify([...(row.scopes ?? [])].sort()) === JSON.stringify([...key.scopes].sort());
          const sameExpiry = (row.expiresAt?.getTime() ?? null) === (key.expiresAt?.getTime() ?? null);
          if (!(sameScopes && sameExpiry && row.name === key.label)) {
            await tx
              .update(apiTokens)
              .set({ name: key.label, scopes: key.scopes, expiresAt: key.expiresAt })
              .where(eq(apiTokens.id, row.id));
            changed = true;
          }
          return { status: 'ok', principalId: principal.id, keyId: row.id, changed };
        });
      } catch (err) {
        if (err instanceof Refused) return { status: err.refusal };
        throw err;
      }
    },
  };
}
