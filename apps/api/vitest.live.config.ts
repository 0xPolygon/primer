import { defineConfig, configDefaults } from 'vitest/config';

// Live-document integration tests: a real y/hub (docker compose) talking to a
// Primer API this suite serves on LIVE_TEST_PRIMER_PORT. Start the stack with
// y/hub pointed at that port, then run `pnpm --filter @primer/api test:live`:
//
//   PROXY_AUTH_HEADER=x-identity PRIMER_INTERNAL_URL=http://host.docker.internal:3998 docker compose up -d --build --wait yhub
//
// (PROXY_AUTH_HEADER enables the proxy sign-in test; without it that test is skipped.)
//
// Env: YHUB_URL (default http://127.0.0.1:4400), PRIMER_INTERNAL_SECRET (the
// compose default), DATABASE_URL_TEST (a migrated *_test database).

function testDatabaseUrl(): string {
  const url = process.env.DATABASE_URL_TEST ?? 'postgres://primer:primer_local_dev@localhost:5432/primer_test';
  if (!new URL(url).pathname.endsWith('_test')) throw new Error('DATABASE_URL_TEST must name a *_test database');
  return url;
}

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['src/**/*.live.test.ts'],
    exclude: [...configDefaults.exclude],
    setupFiles: ['src/testing/setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    env: {
      DATABASE_URL: testDatabaseUrl(),
      YHUB_URL: process.env.YHUB_URL ?? 'http://127.0.0.1:4400',
      PRIMER_INTERNAL_SECRET: process.env.PRIMER_INTERNAL_SECRET ?? 'primer_local_internal_secret',
      PROXY_AUTH_HEADER: process.env.PROXY_AUTH_HEADER ?? '',
      LIVE_TEST_PRIMER_PORT: process.env.LIVE_TEST_PRIMER_PORT ?? '3998',
    },
  },
});
