import '../env.ts';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { createDatabase } from '@primer/db';

import { listKeys, provision, revokeKey  } from './provision.ts';

const usage = `usage:
  provision ensure --spec <file.json>
  provision list --principal <id>
  provision revoke --key <id>`;

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL is required');
}
// Provisioning records no events, so there is nothing to publish after commit.
const db = createDatabase({ url: databaseUrl, onCommittedEvents: () => undefined });

/** Closes the database before the process exits. */
async function exit(code: number): Promise<never> {
  await db.close();
  process.exit(code);
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { spec: { type: 'string' }, principal: { type: 'string' }, key: { type: 'string' } },
});
try {
  const [command] = positionals;
  let result: unknown;
  if (command === 'ensure' && values.spec) {
    result = await provision(db.provisioning, JSON.parse(await readFile(values.spec, 'utf8')));
  } else if (command === 'list' && values.principal) {
    result = await listKeys(db.apiTokens, values.principal);
  } else if (command === 'revoke' && values.key) {
    result = await revokeKey(db.apiTokens, values.key);
  } else {
    console.error(usage);
    await exit(2);
  }
  console.log(JSON.stringify(result));
  await exit(0);
} catch (err) {
  console.error(JSON.stringify({ error: (err as Error).message }));
  await exit(1);
}
