import { defineConfig } from 'vitest/config';

// The suite truncates tables before every test, so refuse anything that is not
// a `_test` database rather than risk wiping a dev database.
function testDatabaseUrl(): string {
  const url =
    process.env.DATABASE_URL_TEST ?? 'postgres://primer:primer_local_dev@localhost:5432/primer_test';
  const dbName = new URL(url).pathname.replace(/^\//, '');
  if (!dbName.endsWith('_test')) {
    throw new Error(`DATABASE_URL_TEST must name a *_test database; got "${dbName}"`);
  }
  return url;
}

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    coverage: { enabled: false },
    // Test files share one database and the setup truncates between tests, so
    // concurrent files would wipe each other's rows.
    fileParallelism: false,
    env: {
      DATABASE_URL: testDatabaseUrl(),
    },
  },
});
