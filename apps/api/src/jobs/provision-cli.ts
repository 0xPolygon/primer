import '../env.ts';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { provision, type ProvisionSpec } from './provision.ts';

const { values } = parseArgs({ options: { spec: { type: 'string' } } });
if (!values.spec) {
  console.error('usage: provision --spec <file.json>');
  process.exit(2);
}
try {
  const spec = JSON.parse(await readFile(values.spec, 'utf8')) as ProvisionSpec;
  console.log(JSON.stringify(await provision(spec)));
  process.exit(0);
} catch (err) {
  console.error(JSON.stringify({ error: (err as Error).message }));
  process.exit(1);
}
