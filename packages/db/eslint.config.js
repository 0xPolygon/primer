import { defineConfig } from 'eslint/config';

import { recommended, typescript } from '@polygonlabs/apps-team-lint';

// ESLint replaces a rule's options across config objects instead of merging
// them, so the shared config's no-restricted-syntax selector (the team's
// `export *` ban) is repeated in every block below that sets the rule. Copied
// unchanged from @polygonlabs/apps-team-lint's recommended config.
const sharedSyntax = [
  {
    selector: 'ExportAllDeclaration:not([source.value=/(^|\\x2F)(generated|__generated__)(\\x2F|$)|\\.gen(\\.[cm]?[jt]sx?)?$/])',
    message: 'Use explicit `export { … }` / `export type { … }` re-exports; `export *` hides which names are types (team standard: explicit barrels).'
  }
];

// Each is an unchecked row type or a way past the package's typed methods,
// matched by shape whatever the tag, receiver or import is called.
const uncheckedRowTypes = [
  {
    selector: 'TaggedTemplateExpression[typeArguments]',
    message: 'No type argument on a template tag: it asserts a row type nothing checks. Decode with .mapWith(decoder), or parse rows in rawRows.ts.'
  },
  {
    selector: 'CallExpression[typeArguments][callee.property.name=/^(execute|unsafe)$/]',
    message: 'No type argument on execute or unsafe: parse the rows with a schema in rawRows.ts.'
  },
  {
    selector: 'CallExpression[typeArguments][callee.property.value=/^(execute|unsafe)$/]',
    message: 'No type argument on execute or unsafe: parse the rows with a schema in rawRows.ts.'
  },
  {
    selector: 'MemberExpression[property.name="$client"]',
    message: 'No $client: the driver client is reached only through the package internals.'
  },
  {
    selector: 'MemberExpression[property.value="$client"]',
    message: 'No $client: the driver client is reached only through the package internals.'
  },
  {
    selector: ':matches(TSAsExpression, TSTypeAssertion)[typeAnnotation.typeName.name="SQL"]',
    message: 'No cast to SQL: decode a computed column with .mapWith(decoder).'
  },
  {
    selector: ':matches(TSAsExpression, TSTypeAssertion)[typeAnnotation.typeName.right.name="SQL"]',
    message: 'No cast to SQL: decode a computed column with .mapWith(decoder).'
  },
  {
    selector: 'CallExpression[typeArguments]:matches([callee.property.name="as"], [callee.property.value="as"])',
    message: 'No type argument on as(): it asserts a column type nothing checks. Decode with .mapWith(decoder).'
  },
  {
    selector: 'TSTypeReference[typeArguments][typeName.name="SQL"]',
    message: 'No type argument on SQL: it asserts a column type nothing checks. Decode with .mapWith(decoder).'
  },
  {
    selector: 'TSTypeReference[typeArguments][typeName.right.name="SQL"]',
    message: 'No type argument on SQL: it asserts a column type nothing checks. Decode with .mapWith(decoder).'
  },
  {
    // The angle-bracket twin of the as-form below.
    selector:
      ':matches(CallExpression:matches([callee.property.name="mapWith"], [callee.property.value="mapWith"]) > TSTypeAssertion, CallExpression:matches([callee.property.name="mapWith"], [callee.property.value="mapWith"]) > :not(MemberExpression) TSTypeAssertion)',
    message: 'No cast in mapWith: decode the value with a decoder that checks it (a Zod parse for a string union).'
  },
  {
    // The arguments of mapWith are its direct children other than the callee.
    selector:
      ':matches(CallExpression:matches([callee.property.name="mapWith"], [callee.property.value="mapWith"]) > TSAsExpression, CallExpression:matches([callee.property.name="mapWith"], [callee.property.value="mapWith"]) > :not(MemberExpression) TSAsExpression)',
    message: 'No cast in mapWith: decode the value with a decoder that checks it (a Zod parse for a string union).'
  }
];

const rawStatementMessage = 'Raw statements go through the one helper in src/rawRows.ts.';

/** Bans each named member in dot, bracket and template-literal form, called or not. */
const memberBans = (pattern) => [
  { selector: `MemberExpression[property.name=${pattern}]`, message: rawStatementMessage },
  { selector: `MemberExpression[property.value=${pattern}]`, message: rawStatementMessage },
  {
    selector: `MemberExpression[property.type="TemplateLiteral"][property.quasis.0.value.cooked=${pattern}]`,
    message: rawStatementMessage
  }
];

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
      'no-restricted-syntax': ['error', ...sharedSyntax, ...uncheckedRowTypes, ...memberBans('/^(execute|unsafe)$/')]
    }
  },
  {
    // The raw-statement helper is the one place that calls execute; the
    // unchecked-row-type bans above still apply there.
    files: ['src/rawRows.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...sharedSyntax, ...uncheckedRowTypes]
    }
  },
  {
    // The upgrade fixture and its test run DDL and a migration's statement
    // text on a scratch database through the driver's untyped unsafe(); no
    // row is read through it. execute and every type argument stay banned.
    files: ['src/testing/upgrade.ts', 'test/migrations.upgrade.test.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...sharedSyntax, ...uncheckedRowTypes, ...memberBans('"execute"')]
    }
  },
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
  }
]);
