import type { Database } from '@primer/db';

import type { AppDeps } from '../app.ts';

import { getTestDatabase } from '../testing/database.ts';

/** AppDeps for a test: the shared test Database unless the test passes its own. */
export function testAppDeps(deps: Omit<AppDeps, 'db'> & { db?: Database }): AppDeps {
  return { ...deps, db: deps.db ?? getTestDatabase() };
}
