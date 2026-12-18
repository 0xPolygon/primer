import { defineConfig } from 'vitest/config';

// Upgrade tier (`pnpm test:upgrade`): starts the last release on an empty
// database, seeds it through its API, then starts this branch's image on the
// same database and compares the answers with expected/from-<version>.ts.
// See docs/development/upgrade-test.md. Needs Docker; not part of the default
// run or of test:image (its files end in .spec.ts).
export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['image-tests/upgrade/**/*.spec.ts'],
    // Two image builds (70-90 s each with a warm cache, several minutes cold)
    // in one hook, and two starts of about 45 s each, migrations included.
    testTimeout: 1_200_000,
    hookTimeout: 1_200_000,
    coverage: { enabled: false },
    // The run's own lines (the old version it resolved, the images and
    // containers it made and removed) are part of its result, so they are
    // printed for a passing run too, whatever reporter the environment picks.
    reporters: ['default'],
    silent: false,
  },
});
