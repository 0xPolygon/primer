import { and, eq, ilike, inArray, ne, notInArray, sql } from 'drizzle-orm';

import type { DatabaseInternals } from './internal.ts';

import { users } from './schema.ts';

/** A service account as the admin screens list it. */
export interface ServiceAccountRow {
  id: string;
  name: string;
  email: string;
  createdAt: Date;
}

/** A person as the pickers show one. */
export interface UserListing {
  id: string;
  displayName: string;
  email: string;
}

export interface UsersModule {
  /** True when the user is flagged `users.is_service_account`; false for an
   *  unflagged or unknown user. */
  isServiceAccount(params: { userId: string }): Promise<boolean>;
  /** Writes the user a sign-in names, in ONE statement: email and display
   *  name are overwritten, and the flag is only ever set, never cleared.
   *  `wasServiceAccount` is the flag before the statement (false for a new
   *  user), `isServiceAccount` the flag after it. */
  upsertFromSignIn(params: {
    id: string;
    email: string;
    displayName: string;
    markAsServiceAccount: boolean;
  }): Promise<{ isServiceAccount: boolean; wasServiceAccount: boolean } | null>;
  /** Every flagged user, by lower-cased name, then id. */
  listServiceAccounts(): Promise<ServiceAccountRow[]>;
  /** The user's id and flag; null when no user has the id. */
  findAccountFlag(params: { userId: string }): Promise<{ id: string; isServiceAccount: boolean } | null>;
  /** Creates a flagged user; null when a user already has the id. The
   *  existence check and the insert are one statement, so two admins creating
   *  the same name can't race. */
  createServiceAccount(params: { id: string; email: string; displayName: string }): Promise<ServiceAccountRow | null>;
  /** Every person except `excludeUserId`, in no particular order. */
  listMentionable(params: { excludeUserId: string }): Promise<UserListing[]>;
  /** The id of a user whose email matches, ignoring case; null when none does. */
  findIdByEmail(params: { email: string }): Promise<string | null>;
  /** People whose display name starts with `prefix` (case-insensitive; the
   *  prefix is a LIKE pattern, not escaped), not in `excludeIds`, by
   *  lower-cased name, at most `limit`. */
  searchByDisplayNamePrefix(params: { prefix: string; excludeIds: string[]; limit: number }): Promise<UserListing[]>;
  /** Name, email and flag of each user in `userIds` that exists, in no
   *  particular order. */
  findContacts(params: { userIds: string[] }): Promise<(UserListing & { isServiceAccount: boolean })[]>;
  /** The user's display name; null when no user has the id. */
  findDisplayName(params: { userId: string }): Promise<string | null>;
  /** The user's id, email and display name; null when no user has the id. */
  findPerson(params: { userId: string }): Promise<{ id: string; email: string; displayName: string } | null>;
  /** The id of every user, in no particular order. */
  listAllIds(): Promise<string[]>;
}

const serviceAccountColumns = {
  id: users.id,
  name: users.displayName,
  email: users.email,
  createdAt: users.createdAt,
};

const listingColumns = { id: users.id, displayName: users.displayName, email: users.email };

/** Decodes a boolean the driver returns for a computed column. */
function decodeBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`expected a boolean column value, got ${typeof value}`);
  }
  return value;
}

export function createUsersModule({ db }: DatabaseInternals): UsersModule {
  return {
    async isServiceAccount({ userId }) {
      const [row] = await db
        .select({ isServiceAccount: users.isServiceAccount })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return row?.isServiceAccount === true;
    },

    async upsertFromSignIn({ id, email, displayName, markAsServiceAccount }) {
      // `prior` reads the row as it was before this statement: every part of
      // one WITH statement sees the same snapshot, so the false-to-true change
      // is known without a second query.
      const prior = db
        .$with('prior')
        .as(db.select({ isServiceAccount: users.isServiceAccount }).from(users).where(eq(users.id, id)));
      const upserted = db.$with('upserted').as(
        db
          .insert(users)
          .values({ id, email, displayName, isServiceAccount: markAsServiceAccount })
          .onConflictDoUpdate({
            target: users.id,
            set: {
              email: sql`excluded.email`,
              displayName: sql`excluded.display_name`,
              isServiceAccount: sql`${users.isServiceAccount} OR excluded.is_service_account`,
            },
          })
          .returning({ isServiceAccount: users.isServiceAccount }),
      );
      const [row] = await db
        .with(prior, upserted)
        .select({
          isServiceAccount: upserted.isServiceAccount,
          wasServiceAccount: sql`COALESCE((SELECT ${prior.isServiceAccount} FROM ${prior}), false)`.mapWith(
            decodeBoolean,
          ),
        })
        .from(upserted);
      return row ?? null;
    },

    async listServiceAccounts() {
      return db
        .select(serviceAccountColumns)
        .from(users)
        .where(eq(users.isServiceAccount, true))
        .orderBy(sql`lower(${users.displayName})`, users.id);
    },

    async findAccountFlag({ userId }) {
      const [row] = await db
        .select({ id: users.id, isServiceAccount: users.isServiceAccount })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return row ?? null;
    },

    async createServiceAccount({ id, email, displayName }) {
      const [row] = await db
        .insert(users)
        .values({ id, email, displayName, isServiceAccount: true })
        .onConflictDoNothing({ target: users.id })
        .returning(serviceAccountColumns);
      return row ?? null;
    },

    async listMentionable({ excludeUserId }) {
      return db
        .select(listingColumns)
        .from(users)
        .where(and(ne(users.id, excludeUserId), eq(users.isServiceAccount, false)));
    },

    async findIdByEmail({ email }) {
      const [row] = await db
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.email}) = ${email.toLowerCase()}`)
        .limit(1);
      return row?.id ?? null;
    },

    async searchByDisplayNamePrefix({ prefix, excludeIds, limit }) {
      return db
        .select(listingColumns)
        .from(users)
        .where(
          and(
            ilike(users.displayName, `${prefix}%`),
            eq(users.isServiceAccount, false),
            notInArray(users.id, excludeIds),
          ),
        )
        .orderBy(sql`lower(${users.displayName})`)
        .limit(limit);
    },

    async findContacts({ userIds }) {
      return db
        .select({ ...listingColumns, isServiceAccount: users.isServiceAccount })
        .from(users)
        .where(inArray(users.id, userIds));
    },

    async findDisplayName({ userId }) {
      const [row] = await db.select({ displayName: users.displayName }).from(users).where(eq(users.id, userId));
      return row?.displayName ?? null;
    },

    async findPerson({ userId }) {
      const [row] = await db
        .select({ id: users.id, email: users.email, displayName: users.displayName })
        .from(users)
        .where(eq(users.id, userId));
      return row ?? null;
    },

    async listAllIds() {
      const rows = await db.select({ id: users.id }).from(users);
      return rows.map((r) => r.id);
    },
  };
}
