#!/usr/bin/env node
// Build apps/api → dist/ using esbuild.
//
// esbuild is a devDependency (build-time only); production runs `node dist/...`
// so the runtime contains no TS executor or TS source. This addresses the
// supply-chain audit finding around tsx being in the production runtime path.
//
// Strategy: bundle @polygonlabs/primer-api-types (workspace package whose
// package.json points at .ts source) and resolve .ts extensions, but keep all
// node_modules deps external so they load from the installed node_modules at
// runtime.

import { readFile, mkdir, copyFile, cp } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const apiRoot = resolve(here, '..');

// Read api/package.json so we know which deps to keep external.
const pkg = JSON.parse(await readFile(resolve(apiRoot, 'package.json'), 'utf-8'));
const external = [
  ...Object.keys(pkg.dependencies ?? {}),
  // Sub-paths of declared deps also count as external. Node will resolve them.
];
// @polygonlabs/primer-api-types and @primer/db are workspace packages whose
// entry points are .ts files — they must be bundled, not external.
const bundled = new Set(['@polygonlabs/primer-api-types', '@primer/db']);
const externalFiltered = external.filter((d) => !bundled.has(d));

const common = {
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  external: externalFiltered,
  // node:fs etc. are auto-external on platform: 'node'.
  sourcemap: true,
  // The database driver is bundled (it reaches the build through @primer/db),
  // and esbuild renames some of its classes in the bundle; without this a
  // database error logs as _DrizzleQueryError instead of DrizzleQueryError.
  keepNames: true,
  logLevel: 'info',
  // Each entry point keeps its file extension via outExtension; default is fine.
};

await build({
  ...common,
  entryPoints: [resolve(apiRoot, 'src/index.ts')],
  outfile: resolve(apiRoot, 'dist/index.js'),
});

await build({
  ...common,
  entryPoints: [resolve(apiRoot, 'src/migrate.ts')],
  outfile: resolve(apiRoot, 'dist/db/migrate.js'),
});

await build({
  ...common,
  entryPoints: [resolve(apiRoot, 'src/jobs/purge-cli.ts')],
  outfile: resolve(apiRoot, 'dist/jobs/purge-cli.js'),
});

await build({
  ...common,
  entryPoints: [resolve(apiRoot, 'src/jobs/provision-cli.ts')],
  outfile: resolve(apiRoot, 'dist/jobs/provision-cli.js'),
});

// The migrate entry reads the migrations from next to the bundle (dist/drizzle).
await cp(resolve(apiRoot, '../../packages/db/drizzle'), resolve(apiRoot, 'dist/drizzle'), {
  recursive: true,
});

// Copy static assets that the runtime reads directly from disk.
// The companion script and the vendored Mermaid bundle are served byte-for-byte
// by their respective routes — esbuild won't bundle them because nothing imports
// them as a module.
await mkdir(resolve(apiRoot, 'dist/companion'), { recursive: true });
await copyFile(
  resolve(apiRoot, 'src/companion/v1.js'),
  resolve(apiRoot, 'dist/companion/v1.js'),
);
// Read the pinned version from the TS constant so this script stays in sync
// without duplicating the literal.
const versionModule = await readFile(
  resolve(apiRoot, 'src/companion/mermaidVersion.ts'),
  'utf-8',
);
const versionMatch = versionModule.match(/MERMAID_VERSION\s*=\s*['"]([^'"]+)['"]/);
if (!versionMatch) {
  throw new Error('Could not extract MERMAID_VERSION from mermaidVersion.ts');
}
const mermaidVersion = versionMatch[1];
await copyFile(
  resolve(apiRoot, `src/companion/mermaid-v${mermaidVersion}.js`),
  resolve(apiRoot, `dist/companion/mermaid-v${mermaidVersion}.js`),
);

console.log(
  `api build complete: dist/index.js, dist/db/migrate.js, dist/drizzle, dist/jobs/purge-cli.js, dist/jobs/provision-cli.js, dist/companion/v1.js, dist/companion/mermaid-v${mermaidVersion}.js`,
);
