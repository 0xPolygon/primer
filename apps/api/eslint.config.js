import { defineConfig } from 'eslint/config';

import { recommended, typescript } from '@polygonlabs/apps-team-lint';

const dbClientMessage = 'Reach the database through the module that owns the query, not the client.';

export default defineConfig([
  ...recommended({ globals: 'node' }),
  ...typescript({ tsconfigRootDir: import.meta.dirname }),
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
    // The database client is reached only through the modules that own a
    // query; anything new goes through one of them. The ratchet fails on a new
    // file under apps/api/src that names the client in an import, re-export or
    // import() written on one line with a plain quoted relative path; any
    // other spelling is review's to catch.
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              // Every spelling of the path: no extension, `.ts` or `.js`.
              group: ['**/db/client', '**/db/client.*'],
              message: dbClientMessage
            }
          ]
        }
      ]
    }
  },
  {
    // From inside src/db the client is a sibling, so the import has no
    // `db/` in it and the pattern above cannot see it.
    files: ['src/db/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['**/db/client', '**/db/client.*'], message: dbClientMessage },
            { regex: '^\\./client(\\.\\w+)?$', message: dbClientMessage }
          ]
        }
      ]
    }
  },
  {
    files: [
      'src/auth/bearer.ts',
      'src/auth/oauth/authorize.ts',
      'src/auth/oauth/bearer.ts',
      'src/auth/oauth/clients.ts',
      'src/auth/oauth/consentPage.ts',
      'src/auth/oauth/grants.ts',
      'src/auth/oauth/revoke.ts',
      'src/auth/oauth/testlib.ts',
      'src/auth/oauth/token.ts',
      'src/auth/serviceAccountRule.ts',
      'src/auth/session.ts',
      'src/external/otp.ts',
      'src/external/session.ts',
      'src/jobs/provision.ts',
      'src/jobs/purge.ts',
      'src/lib/events.ts',
      'src/lib/permissions.ts',
      'src/mcp/tools.ts',
      'src/notifications/mailgun.ts',
      'src/routes/auth.ts',
      'src/routes/authorizations.ts',
      'src/routes/collaborators.ts',
      'src/routes/comments.ts',
      'src/routes/documentFolder.ts',
      'src/routes/documents.ts',
      'src/routes/externalShare.ts',
      'src/routes/externalShareAdmin.ts',
      'src/routes/folders.ts',
      'src/routes/health.ts',
      'src/routes/library.ts',
      'src/routes/me.ts',
      'src/routes/serviceAccounts.ts',
      'src/routes/threads.ts',
      'src/routes/tokenSummary.ts',
      'src/routes/users.ts',
      'src/routes/versionContent.ts',
      'src/routes/versions.ts',
      'src/services/adminStats.ts',
      'src/testing/setup.ts'
    ],
    rules: { 'no-restricted-imports': 'off' }
  },
  {
    files: ['**/*.{test,spec}.ts', 'src/test/**', 'src/testing/**'],
    rules: { 'no-restricted-imports': 'off' }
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
