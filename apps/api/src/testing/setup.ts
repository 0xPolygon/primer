import { truncateAll } from '@primer/db/testing';
import { afterAll, beforeEach } from 'vitest';

import { sql } from '../db/client.ts';

// Loaded on first use, not at import: the test database's event hook pulls in
// the app's modules, and a test file that mocks one of them (vi.mock) must see
// its mock applied before they first load.
const testDatabase = async () => (await import('./database.ts')).getTestDatabase();

beforeEach(async () => {
  await truncateAll(await testDatabase());
});

afterAll(async () => {
  await (await testDatabase()).close();
  await sql.end({ timeout: 5 });
});
