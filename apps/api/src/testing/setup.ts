import { truncateAll } from '@primer/db/testing';
import { afterAll, beforeEach } from 'vitest';

import { getTestDatabase } from './database.ts';

beforeEach(async () => {
  await truncateAll(getTestDatabase());
});

afterAll(async () => {
  await getTestDatabase().close();
});
