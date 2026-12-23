import { defineConfig } from 'eslint/config';

import { frontend, recommended, typescript } from '@polygonlabs/apps-team-lint';

const driverMessage =
  'Only packages/db talks to the database driver; call a method of the @primer/db Database instead.';

export default defineConfig([
  ...recommended({ globals: 'browser' }),
  ...typescript({ tsconfigRootDir: import.meta.dirname }),
  ...frontend(),
  {
    ignores: [
      '.claude/**',
      '**/dist/**',
      '**/out-tsc/**',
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
    // Config files outside the package tsconfig that the project service
    // cannot otherwise parse.
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['vitest.config.ts']
        }
      }
    }
  },
  {
    // Only packages/db reaches the database driver or its internals; the
    // package's testing entry point is the one subpath others may import.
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
  }
]);
