import { and, desc, eq, isNull, lt, or, sql } from 'drizzle-orm';

import type { ApiTokenScope } from '@polygonlabs/primer-api-types';

import { canonicalScopes, isApiTokenScope } from '@polygonlabs/primer-api-types';

import type { Tx } from '../events.ts';
import type { DatabaseInternals } from '../internal.ts';

import { oauthClients, oauthGrants } from '../schema.ts';

/** The audience a grant or token is for: Primer itself or its MCP endpoint. */
export type ResourcePath = '/' | '/mcp';

/** An OAuth grant: one per (user, client), read with its client's name and
 *  callbacks. Scopes are decoded (unknown names dropped, canonical order). */
export interface OAuthGrant {
  id: string;
  userId: string;
  clientId: string;
  clientName: string;
  clientRedirectUris: string[];
  /** As stored; '' = show the client name. */
  label: string;
  scopes: ApiTokenScope[];
  resourcePath: ResourcePath;
  createdAt: Date;
  updatedAt: Date;
  lastUsedAt: Date | null;
}

export interface OAuthGrantsModule {
  /** The user's grant for this client; null when there is none. */
  findGrant(params: { userId: string; clientId: string }): Promise<OAuthGrant | null>;
  getGrant(params: { grantId: string }): Promise<OAuthGrant | null>;
  /** The user's grants, newest first. */
  listGrants(params: { userId: string }): Promise<OAuthGrant[]>;
  /** Sets the grant's label and marks it updated, with no owner check. */
  updateLabel(params: { grantId: string; label: string }): Promise<void>;
  /** Stores a new grant whose id the caller chose. */
  insertGrant(params: {
    id: string;
    userId: string;
    clientId: string;
    scopes: readonly ApiTokenScope[];
    label: string;
    resourcePath: ResourcePath;
  }): Promise<void>;
  /** Renames the user's grant; false when the user has no grant with the id. */
  renameGrant(params: { userId: string; grantId: string; label: string }): Promise<boolean>;
  /** Deletes the grant in its own transaction, which cascades to its codes
   *  and tokens. `userId` null = no owner check. False when nothing was
   *  deleted. */
  revokeGrant(params: { userId: string | null; grantId: string }): Promise<boolean>;
  /** Notes use, at most once a minute per grant (on the database clock). */
  touchGrant(params: { grantId: string }): Promise<void>;
  /**
   * Narrows the user's grant to `scopes`, in place, under the grant lock that
   * rotation takes. 'not_found' when it isn't theirs; 'wider' when `scopes` is
   * empty or holds anything the grant lacks.
   */
  narrowGrant(params: {
    userId: string;
    grantId: string;
    scopes: readonly ApiTokenScope[];
  }): Promise<'ok' | 'not_found' | 'wider'>;
}

/** Stored scope names as fine scopes, in canonical order: unknown names are
 *  dropped, and anything but an array holds none. */
export function decodeScopes(raw: unknown): ApiTokenScope[] {
  return Array.isArray(raw) ? canonicalScopes(raw.filter(isApiTokenScope)) : [];
}

/** What a token may do: what it was approved for (`stored`), within the
 *  grant's current scopes. A refresh never widens. */
export function scopesWithin(grant: OAuthGrant, stored: unknown): ApiTokenScope[] {
  const asked = decodeScopes(stored);
  return grant.scopes.filter((s) => asked.includes(s));
}

const grantColumns = {
  id: oauthGrants.id,
  userId: oauthGrants.userId,
  clientId: oauthGrants.clientId,
  clientName: oauthClients.clientName,
  clientRedirectUris: oauthClients.redirectUris,
  label: oauthGrants.label,
  scopes: oauthGrants.scopes,
  resourcePath: oauthGrants.resourcePath,
  createdAt: oauthGrants.createdAt,
  updatedAt: oauthGrants.updatedAt,
  lastUsedAt: oauthGrants.lastUsedAt,
};

type Reader = Pick<Tx, 'select'>;

function selectGrants(reader: Reader) {
  return reader
    .select(grantColumns)
    .from(oauthGrants)
    .innerJoin(oauthClients, eq(oauthClients.clientId, oauthGrants.clientId));
}

function toGrant(row: Awaited<ReturnType<typeof selectGrants>>[number]): OAuthGrant {
  return {
    ...row,
    scopes: decodeScopes(row.scopes),
    resourcePath: row.resourcePath === '/' ? '/' : '/mcp',
  };
}

/** `reader`: a transaction already holding the grant's lock reads through itself. */
async function readGrant(reader: Reader, grantId: string): Promise<OAuthGrant | null> {
  const [row] = await selectGrants(reader).where(eq(oauthGrants.id, grantId)).limit(1);
  return row ? toGrant(row) : null;
}

/** Locks the grant a code or refresh token belongs to, so rotation, reuse
 *  detection, narrowing and revocation serialize on it, then reads it. */
export async function lockGrant(tx: Tx, grantId: string): Promise<OAuthGrant | null> {
  const locked = await tx.select({ id: oauthGrants.id }).from(oauthGrants).where(eq(oauthGrants.id, grantId)).for('update');
  if (locked.length === 0) return null;
  return readGrant(tx, grantId);
}

/** Deletes the grant inside `tx`; `userId` null = no owner check. */
export async function deleteGrant(
  tx: Tx,
  { userId, grantId }: { userId: string | null; grantId: string },
): Promise<boolean> {
  const rows = await tx
    .delete(oauthGrants)
    .where(userId === null ? eq(oauthGrants.id, grantId) : and(eq(oauthGrants.id, grantId), eq(oauthGrants.userId, userId)))
    .returning({ id: oauthGrants.id });
  return rows.length > 0;
}

const covers = (ceiling: readonly ApiTokenScope[], wanted: readonly ApiTokenScope[]) =>
  wanted.every((s) => ceiling.includes(s));

export function createOAuthGrantsModule({ db }: DatabaseInternals): OAuthGrantsModule {
  return {
    async findGrant({ userId, clientId }) {
      const [row] = await selectGrants(db)
        .where(and(eq(oauthGrants.userId, userId), eq(oauthGrants.clientId, clientId)))
        .limit(1);
      return row ? toGrant(row) : null;
    },

    async getGrant({ grantId }) {
      return readGrant(db, grantId);
    },

    async listGrants({ userId }) {
      const rows = await selectGrants(db).where(eq(oauthGrants.userId, userId)).orderBy(desc(oauthGrants.createdAt));
      return rows.map(toGrant);
    },

    async updateLabel({ grantId, label }) {
      await db.update(oauthGrants).set({ label, updatedAt: sql`now()` }).where(eq(oauthGrants.id, grantId));
    },

    async insertGrant({ id, userId, clientId, scopes, label, resourcePath }) {
      await db
        .insert(oauthGrants)
        .values({ id, userId, clientId, scopes: [...scopes], label, resourcePath, updatedAt: sql`now()` });
    },

    async renameGrant({ userId, grantId, label }) {
      const rows = await db
        .update(oauthGrants)
        .set({ label, updatedAt: sql`now()` })
        .where(and(eq(oauthGrants.id, grantId), eq(oauthGrants.userId, userId)))
        .returning({ id: oauthGrants.id });
      return rows.length > 0;
    },

    async revokeGrant({ userId, grantId }) {
      return db.transaction((tx) => deleteGrant(tx, { userId, grantId }));
    },

    async touchGrant({ grantId }) {
      await db
        .update(oauthGrants)
        .set({ lastUsedAt: sql`now()` })
        .where(
          and(
            eq(oauthGrants.id, grantId),
            or(isNull(oauthGrants.lastUsedAt), lt(oauthGrants.lastUsedAt, sql`now() - interval '60 seconds'`)),
          ),
        );
    },

    async narrowGrant({ userId, grantId, scopes }) {
      return db.transaction(async (tx) => {
        const locked = await tx
          .select({ id: oauthGrants.id })
          .from(oauthGrants)
          .where(and(eq(oauthGrants.id, grantId), eq(oauthGrants.userId, userId)))
          .for('update');
        if (locked.length === 0) return 'not_found' as const;
        const grant = await readGrant(tx, grantId);
        if (!grant) throw new Error(`grant ${grantId} was locked but could not be read`);
        if (scopes.length === 0 || !covers(grant.scopes, scopes)) return 'wider' as const;
        await tx.update(oauthGrants).set({ scopes: [...scopes], updatedAt: sql`now()` }).where(eq(oauthGrants.id, grantId));
        return 'ok' as const;
      });
    },
  };
}
