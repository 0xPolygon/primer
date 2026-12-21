import type { Database } from '@primer/db';

import { createDatabase } from '@primer/db';

import { publishDocEvents } from '../lib/events.ts';

let testDatabase: Database | undefined;

/** The one Database the test run shares, on the test URL that vitest passes in DATABASE_URL. */
export function getTestDatabase(): Database {
  if (!testDatabase) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error('DATABASE_URL is required');
    }
    testDatabase = createDatabase({ url, onCommittedEvents: publishDocEvents });
  }
  return testDatabase;
}
