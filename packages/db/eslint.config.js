import { defineConfig } from 'eslint/config';

import { recommended, typescript } from '@polygonlabs/apps-team-lint';

export default defineConfig([
  ...recommended({ globals: 'node' }),
  ...typescript({ tsconfigRootDir: import.meta.dirname }),
  {
    // Config files outside the package tsconfig that the project service
    // cannot otherwise parse.
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['drizzle.config.ts', 'vitest.config.ts']
        }
      }
    }
  },
  {
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TaggedTemplateExpression[tag.name="sql"][typeArguments]',
          message: 'No type argument on the sql tag: decode a computed column with .mapWith(decoder).'
        },
        {
          selector: 'CallExpression[callee.property.name="execute"][typeArguments]',
          message: 'No type argument on execute: parse the rows with a schema in rawRows.ts.'
        },
        {
          selector: 'CallExpression[callee.property.name="execute"]',
          message: 'Raw statements go through the one helper in src/rawRows.ts.'
        }
      ]
    }
  },
  {
    // The raw-statement helper is the one place that calls execute; the type
    // argument bans above still apply there.
    files: ['src/rawRows.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TaggedTemplateExpression[tag.name="sql"][typeArguments]',
          message: 'No type argument on the sql tag: decode a computed column with .mapWith(decoder).'
        },
        {
          selector: 'CallExpression[callee.property.name="execute"][typeArguments]',
          message: 'No type argument on execute: parse the rows with a schema in rawRows.ts.'
        }
      ]
    }
  },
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
  }
]);
