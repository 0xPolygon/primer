import '../env.ts';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { migrateDatabase } from '@primer/db';

const isTest = process.argv.includes('test');
const url = isTest ? process.env.DATABASE_URL_TEST : process.env.DATABASE_URL;
if (!url) {
  throw new Error(`${isTest ? 'DATABASE_URL_TEST' : 'DATABASE_URL'} is required`);
}

// Resolve the migrations relative to this file so the script works regardless
// of cwd. The build copies them next to the bundle (dist/drizzle); from source
// they are in packages/db.
const here = dirname(fileURLToPath(import.meta.url));
const builtFolder = resolve(here, '../drizzle');
const migrationsFolder = existsSync(builtFolder)
  ? builtFolder
  : resolve(here, '../../../../packages/db/drizzle');

await migrateDatabase({ url, migrationsFolder });
console.log('Migrations applied.');
