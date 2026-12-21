import { defineConfig } from 'eslint/config';

import { recommended, typescript } from '@polygonlabs/apps-team-lint';

const driverMessage =
  'Only packages/db talks to the database driver; call a method of the @primer/db Database instead.';
const testingMessage =
  '@primer/db/testing is for tests and test helpers only; production code calls Database methods.';
const testHelperMessage =
  'Test helpers (src/test, src/testing, testlib files) are for tests only; production code calls Database methods.';

export default defineConfig([
  ...recommended({ globals: 'node' }),
  ...typescript({ tsconfigRootDir: import.meta.dirname }),
  {
    ignores: [
      '.claude/**',
      '**/dist/**',
      // tsc emits nowhere today (noEmit); an out-tsc directory would sit at the
      // package root, so only that one is ignored and src/ stays linted.
      'out-tsc/**',
      // Local output that .gitignore ignores; CI's checkout never has it.
      // Keep in step with .gitignore.
      '**/coverage/**',
      '**/tmp/**',
      '**/.vitest-tmp/**',
      '**/.vite/**',
      '**/.superpowers/**',
      '**/.primer/**',
      'storage/**',
      // Vendored third-party bundle served as a static asset; not our source.
      '**/companion/mermaid-*.js'
    ]
  },
  {
    // Only packages/db reaches the database driver or its internals.
    // @primer/db/testing is allowed only in the test files and helpers below.
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'drizzle-orm', message: driverMessage },
            { name: 'drizzle-kit', message: driverMessage },
            { name: 'postgres', message: driverMessage }
          ],
          patterns: [
            { group: ['drizzle-orm/*', 'drizzle-kit/*', 'postgres/*'], message: driverMessage },
            {
              group: ['@primer/db/*'],
              message: testingMessage
            }
          ]
        }
      ]
    }
  },
  {
    // Production code must not reach the test helpers either: they hand out
    // @primer/db/testing (truncateAll and the seed and delete fixtures), so
    // importing one would carry the fixtures into the server. Same driver
    // and @primer/db rules as above, plus the helper paths.
    files: ['src/**'],
    ignores: ['**/*.test.ts', '**/*.testlib.ts', 'src/test/**', 'src/testing/**', 'src/auth/oauth/testlib.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'drizzle-orm', message: driverMessage },
            { name: 'drizzle-kit', message: driverMessage },
            { name: 'postgres', message: driverMessage }
          ],
          patterns: [
            { group: ['drizzle-orm/*', 'drizzle-kit/*', 'postgres/*'], message: driverMessage },
            {
              group: ['@primer/db/*'],
              message: testingMessage
            },
            { regex: '^\\.{1,2}/(.*/)?(test|testing)/', message: testHelperMessage },
            { regex: '^\\.{1,2}/(.*/)?([^/]*\\.)?testlib(\\.[cm]?[jt]s)?$', message: testHelperMessage }
          ]
        }
      ]
    }
  },
  {
    files: [
      '**/*.test.ts',
      'src/test/**',
      'src/testing/**',
      'src/auth/oauth/testlib.ts',
      'container-tests/**'
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'drizzle-orm', message: driverMessage },
            { name: 'drizzle-kit', message: driverMessage },
            { name: 'postgres', message: driverMessage }
          ],
          patterns: [
            { group: ['drizzle-orm/*', 'drizzle-kit/*', 'postgres/*'], message: driverMessage },
            {
              group: ['@primer/db/*', '!@primer/db/testing'],
              message: driverMessage
            }
          ]
        }
      ]
    }
  },
  {
    // Config files outside the package tsconfig that the project service
    // cannot otherwise parse.
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            'drizzle.config.ts',
            'vitest.config.ts',
            'vitest.browser.config.ts',
            'vitest.image.config.ts',
            'image-tests/*.ts'
          ]
        }
      }
    }
  }
]);
