import { defineConfig } from 'vitest/config';

// Image tier (`pnpm test:image`): builds the release image, or uses the one in
// PRIMER_TEST_IMAGE, and runs its entry points in a container against a
// throwaway Postgres. Needs Docker; not part of the default run.
export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['image-tests/**/*.test.ts'],
    testTimeout: 600_000,
    hookTimeout: 600_000,
    coverage: { enabled: false },
  },
});
