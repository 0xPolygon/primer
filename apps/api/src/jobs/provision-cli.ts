import '../env.ts';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import type {ProvisionSpec} from './provision.ts';

import { listKeys, provision, revokeKey  } from './provision.ts';

const usage = `usage:
  provision ensure --spec <file.json>
  provision list --principal <id>
  provision revoke --key <id>`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { spec: { type: 'string' }, principal: { type: 'string' }, key: { type: 'string' } },
});
try {
  const [command] = positionals;
  let result: unknown;
  if (command === 'ensure' && values.spec) {
    result = await provision(JSON.parse(await readFile(values.spec, 'utf8')) as ProvisionSpec);
  } else if (command === 'list' && values.principal) {
    result = await listKeys(values.principal);
  } else if (command === 'revoke' && values.key) {
    result = await revokeKey(values.key);
  } else {
    console.error(usage);
    process.exit(2);
  }
  console.log(JSON.stringify(result));
  process.exit(0);
} catch (err) {
  console.error(JSON.stringify({ error: (err as Error).message }));
  process.exit(1);
}
