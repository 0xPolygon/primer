import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { call, fillPath, type Actor } from './client.ts';
import { compareUpgrade, findDifferences, formatDifference, type Answers, type ExpectedRow } from './compare.ts';
import { READS, REMOVED_ROUTE_READS, VOLATILE, readLabel } from './reads.ts';
import { KEY_NAMES, keyOf, seed, type Seeded } from './seed.ts';
import { createStack, resolveOldVersion, type OldVersion, type Stack } from './stack.ts';

// Does the data the last release wrote through its API come through this
// branch's migrations the way the table for that release step says?
//
// The last release is started on an empty database and seeded through its
// API; a fixed list of reads is answered; then this branch's image starts on
// the same database (its start command runs the migrations, as a deploy does)
// and answers the same reads. The differences must equal the table in
// expected/from-<old version>.ts; no file there means none are expected.
//
// After the last comparison come the post-upgrade actions: a few requests that
// write, made with a credential the old version issued. They run last because
// writing changes what a read answers, so nothing read after one is compared.
//
// Last, this branch's image is started once more on a second, empty database
// and the same seed is run against it (skipping the steps the old version
// alone has, see seed.ts). A pull request that removes or breaks a create
// route the seed uses fails there, so the seed cannot fall behind the code.
//
// PRIMER_UPGRADE_FROM_REF names another old version, PRIMER_UPGRADE_FROM_IMAGE
// an old image already built, PRIMER_TEST_IMAGE a new image already built.

const expectedDir = join(import.meta.dirname, 'expected');
const log = (line: string) => console.log(`[upgrade] ${line}`);

let old: OldVersion;
let table: readonly ExpectedRow[] = [];
let tableName = '';
let stack: Stack | undefined;
let oldImage = '';
let newImage = '';
/** Set when the comparison has finished: the new version, still running, and what was seeded. */
let upgraded: { base: string; seeded: Seeded } | undefined;

/** A table is for one release step. Any other file in expected/ is left over from an earlier step. */
async function loadTable(version: string): Promise<void> {
  const files = existsSync(expectedDir) ? readdirSync(expectedDir).filter((f) => /^from-.+\.ts$/.test(f)) : [];
  const own = `from-${version}.ts`;
  const stale = files.filter((f) => f !== own);
  if (stale.length > 0) {
    throw new Error(
      `stale table: ${stale.map((f) => `expected/${f}`).join(', ')} is not for this run, which upgrades from ${old.ref}. ` +
        'A table describes one release step; delete it, or name its old version with PRIMER_UPGRADE_FROM_REF.',
    );
  }
  if (files.includes(own)) {
    table = ((await import(join(expectedDir, own))) as { expected: readonly ExpectedRow[] }).expected;
    tableName = `expected/${own}`;
  } else {
    table = [];
    tableName = `expected/${own} (absent: no differences expected)`;
  }
}

function actorFor(seeded: Seeded, as: (typeof READS)[number]['as']): Actor {
  if (typeof as === 'string') return { person: as };
  return { key: as.key, ...keyOf(seeded, as.key) };
}

async function readAll(base: string, seeded: Seeded): Promise<Answers> {
  const answers = new Map<string, { status: number; body: unknown }>();
  for (const read of [...READS, ...REMOVED_ROUTE_READS]) {
    answers.set(readLabel(read), await call(base, actorFor(seeded, read.as), 'GET', fillPath(read.path, seeded.ids)));
  }
  return answers;
}

/** Each old key still names its owner. A key the server refused would answer as the other person (client.ts). */
async function checkKeys(base: string, seeded: Seeded, when: string): Promise<void> {
  for (const key of KEY_NAMES) {
    const { token, owner } = keyOf(seeded, key);
    const me = await call(base, { key, token, owner }, 'GET', '/api/me');
    expect(me.status, `GET /api/me as key "${key}" ${when}`).toBe(200);
    expect(me.body, `GET /api/me as key "${key}" ${when}`).toMatchObject({ id: owner });
  }
}

beforeAll(async () => {
  old = resolveOldVersion();
  log(`upgrading from ${old.ref} (${old.how})`);
  // Before any image is built or container started: a stale table fails at once.
  await loadTable(old.version);
  log(`table: ${tableName}`);

  stack = createStack(log);
  oldImage = process.env.PRIMER_UPGRADE_FROM_IMAGE || stack.buildFromRef('old', old.ref);
  newImage = process.env.PRIMER_TEST_IMAGE || stack.buildFromWorkingTree('new');
  stack.startServices(oldImage);
});

afterAll(() => {
  stack?.teardown();
});

describe('upgrade from the last release', () => {
  it('carries the data of the last release through this branch\'s migrations as the table says', async () => {
    const s = stack!;
    log(`starting the old image ${oldImage}`);
    const oldBase = await s.startPrimer('old', oldImage);
    const seeded = await seed(oldBase, { target: 'old', oldVersion: old.version });
    await checkKeys(oldBase, seeded, 'before the upgrade');

    // Some reads write (opening a document records a view that the library
    // then shows), so the first pass only warms up and is thrown away.
    await readAll(oldBase, seeded);
    const first = await readAll(oldBase, seeded);
    const second = await readAll(oldBase, seeded);
    const unstable = findDifferences(first, second, VOLATILE);
    if (unstable.length > 0) {
      throw new Error(
        'the reads are not stable: two reads on the old version differ, so a difference after the upgrade ' +
          'could not be told from one the reads cause. Each needs a VOLATILE entry with its reason, ' +
          `or a change to the read list:\n${unstable.map(formatDifference).join('\n')}`,
      );
    }

    s.stopPrimer('old');
    log(`starting the new image ${newImage} on the same database`);
    const newBase = await s.startPrimer('new', newImage);
    const after = await readAll(newBase, seeded);

    const problems = compareUpgrade(second, after, VOLATILE, table, tableName);
    expect(problems.join('\n')).toBe('');
    await checkKeys(newBase, seeded, 'after the upgrade');
    upgraded = { base: newBase, seeded };
  });

  describe('post-upgrade actions', () => {
    it('an upgraded scoped key creates an organisation-visible document', async () => {
      if (!upgraded) throw new Error('the comparison above did not finish, so there is no upgraded version to act on');
      const { base, seeded } = upgraded;
      // "writer" held documents:write, which the upgrade turns into documents:write
      // plus documents:create_org: it can still ask for a document the whole
      // organisation sees. A key without create_org would get a private one.
      const writer: Actor = { key: 'writer', ...keyOf(seeded, 'writer') };
      const form = new FormData();
      form.set(
        'file',
        new Blob(['<!doctype html><html><head><title>Made after</title></head><body><p>A key from before.</p></body></html>'], {
          type: 'text/html',
        }),
        'after.html',
      );
      form.set('title', 'Made after the upgrade');
      form.set('visibility', 'org');
      const made = await call(base, writer, 'POST', '/api/upload', form);
      expect(made.status, 'POST /api/upload as key "writer" after the upgrade').toBe(200);
      const { documentId } = made.body as { documentId: string };

      // Not a comparison: these two reads check this action only. The key's owner
      // is the author, and the other person sees the document because it is
      // visible to the organisation (a private one would not be).
      const asOwner = await call(base, { person: 'mock-user-1' }, 'GET', `/api/documents/${documentId}`);
      expect(asOwner.status, 'the author reads the document the key made').toBe(200);
      expect(asOwner.body).toMatchObject({ myRole: 'owner' });
      const asOther = await call(base, { person: 'mock-user-2' }, 'GET', `/api/documents/${documentId}`);
      expect(asOther.status, 'the other person reads the document the key made').toBe(200);
      log('post-upgrade actions: an upgraded scoped key created an organisation-visible document: passed');
    });
  });

  it('runs the same seed on this branch\'s image, on a database the old version never touched', async () => {
    if (!upgraded) throw new Error('the comparison above did not finish, so the upgraded version is not running');
    const s = stack!;
    s.stopPrimer('new');
    s.createDatabase('primer_fresh');
    log(`starting the new image ${newImage} on an empty database`);
    const freshBase = await s.startPrimer('fresh', newImage, 'primer_fresh');
    await seed(freshBase, { target: 'new', oldVersion: old.version });
  });
});
