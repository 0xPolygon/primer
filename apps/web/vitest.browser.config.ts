import { defineConfig } from 'vitest/config';

// Real-browser tier (`pnpm --filter @primer/web test:browser`). Two Chrome
// contexts edit one live document through a real y/hub; it needs Docker, a
// database and an installed Google Chrome, so it stays out of the default
// `pnpm test`. See e2e/liveDocs.browser.test.ts for what must be running.
export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['e2e/**/*.browser.test.ts'],
    coverage: { enabled: false },
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
