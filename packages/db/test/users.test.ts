import { randomUUID } from 'node:crypto';

import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Database } from '../src/create.ts';

import { createDatabase } from '../src/create.ts';
import { internalsOf } from '../src/internal.ts';
import { users } from '../src/schema.ts';
import { readUsers } from '../src/testing/read.ts';

// The sign-in upsert on real rows. It is one statement that writes the user
// and reads the flag as it was before the write, through a decoded computed
// column; the route tests see only the log line that depends on it.

let database!: Database;
const run = randomUUID();
const ids: string[] = [];

function newId(label: string): string {
  const id = `users-test-${label}-${run}`;
  ids.push(id);
  return id;
}

async function storedUser(id: string) {
  const { db } = internalsOf(database);
  const [row] = await db
    .select({ email: users.email, displayName: users.displayName, isServiceAccount: users.isServiceAccount })
    .from(users)
    .where(eq(users.id, id));
  return row;
}

beforeAll(() => {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  database = createDatabase({ url, onCommittedEvents: () => undefined });
});

afterAll(async () => {
  const { db } = internalsOf(database);
  await db.delete(users).where(inArray(users.id, ids));
  await database.close();
});

describe('users.upsertFromSignIn', () => {
  // Defect caught: the before-flag read after the write (a second statement,
  // or a select over the upserted row), which reports a user gaining the flag
  // as already flagged; or a new user's missing row decoded as anything but
  // false.
  it('reports the flag before and after for a new and an existing user gaining it', async () => {
    const fresh = newId('fresh');
    expect(
      await database.users.upsertFromSignIn({ id: fresh, email: 'a@example.test', displayName: 'A', markAsServiceAccount: true }),
    ).toEqual({ isServiceAccount: true, wasServiceAccount: false });

    const person = newId('person');
    expect(
      await database.users.upsertFromSignIn({ id: person, email: 'b@example.test', displayName: 'B', markAsServiceAccount: false }),
    ).toEqual({ isServiceAccount: false, wasServiceAccount: false });
    expect(
      await database.users.upsertFromSignIn({ id: person, email: 'b@example.test', displayName: 'B', markAsServiceAccount: true }),
    ).toEqual({ isServiceAccount: true, wasServiceAccount: false });
    expect(await storedUser(person)).toHaveProperty('isServiceAccount', true);
  });

  // Defect caught: a sign-in that clears the flag (the claim overwriting the
  // stored flag instead of OR-ing with it), or that fails to overwrite the
  // email and display name.
  it('keeps an existing flag on a sign-in without the claim and overwrites email and name', async () => {
    const flagged = newId('flagged');
    await database.users.upsertFromSignIn({ id: flagged, email: 'c@example.test', displayName: 'C', markAsServiceAccount: true });
    expect(
      await database.users.upsertFromSignIn({
        id: flagged,
        email: 'c2@example.test',
        displayName: 'C2',
        markAsServiceAccount: false,
      }),
    ).toEqual({ isServiceAccount: true, wasServiceAccount: true });
    expect(await storedUser(flagged)).toEqual({ email: 'c2@example.test', displayName: 'C2', isServiceAccount: true });
  });
});

describe('the seeded mock user', () => {
  // Defect caught: migration 0001's seed row lost or changed (its id, e-mail
  // or display name); AUTH_MODE=mock signs requests in as that user by
  // default, and the test setup keeps exactly that row between tests.
  it('reads back with its id, e-mail and display name', async () => {
    const rows = await readUsers({ database, id: 'mock-user-1' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'mock-user-1', email: 'mock@polygon.technology', displayName: 'Mock User' });
  });
});
