import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Actor } from './client.ts';
import type { Answers, Difference, ExpectedRow } from './compare.ts';
import type { Read } from './reads.ts';
import type { Seeded } from './seed.ts';
import type { OldVersion, Stack } from './stack.ts';

import { call, fillPath, PERSONS, signIn } from './client.ts';
import {
  ABSENT,
  compareUpgrade,
  findDifferences,
  findEmptyReads,
  formatDifference,
  matchTable,
} from './compare.ts';
import { EMPTY_BY_DESIGN, NEW_ROUTE_READS, READS, REMOVED_ROUTE_READS, VOLATILE, readLabel } from './reads.ts';
import { CONNECTOR, CREDENTIAL_NAMES, keyOf, seed } from './seed.ts';
import { createStack, resolveOldVersion } from './stack.ts';

// Does the data the last release wrote through its API come through this
// branch's migrations the way the table for that release step says?
//
// Both versions run as production does (NODE_ENV=production, AUTH_MODE=okta),
// and people sign in through a stand-in identity provider (idp.ts) with real
// HTTP calls. The last release is started on an empty database and seeded
// through its API; a fixed list of reads is answered; then this branch's image starts on
// the same database (its start command runs the migrations, as a deploy does)
// and answers the same reads. The differences must equal the table in
// expected/from-<old version>.ts; no file there means none are expected.
// Routes the last release does not have are read after the upgrade only, and
// the table's rows for them are checked against that answer as literals.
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

function actorFor(seeded: Seeded, as: Read['as']): Actor {
  if (typeof as === 'string') return { person: as, session: seeded.sessions[as] };
  return { key: as.key, ...keyOf(seeded, as.key) };
}

async function readEach(base: string, seeded: Seeded, reads: readonly Read[]): Promise<Map<string, { status: number; body: unknown }>> {
  const answers = new Map<string, { status: number; body: unknown }>();
  for (const read of reads) {
    const { status, body } = await call(base, actorFor(seeded, read.as), read.method ?? 'GET', fillPath(read.path, seeded.ids));
    answers.set(readLabel(read), { status, body: read.statusOnly ? null : body });
  }
  return answers;
}

/**
 * The value at a place written as in the table: `.field`, `[2]`, or
 * `[field="value"]` for the one list element with that value. A place that
 * matches nothing, or more than one element, is ABSENT.
 */
function valueAt(body: unknown, place: string): unknown {
  const step = /\.?([A-Za-z_][\w]*)|\[(\d+)\]|\[([A-Za-z_]\w*)=("(?:[^"\\]|\\.)*")\]/y;
  let at: unknown = body;
  for (let i = 0; i < place.length; ) {
    step.lastIndex = i;
    const m = step.exec(place);
    if (!m) throw new Error(`cannot read the place ${place}`);
    i = step.lastIndex;
    if (m[1] !== undefined) {
      at = typeof at === 'object' && at !== null && !Array.isArray(at) && m[1] in at ? (at as Record<string, unknown>)[m[1]] : ABSENT;
    } else if (m[2] !== undefined) {
      at = Array.isArray(at) && Number(m[2]) < at.length ? at[Number(m[2])] : ABSENT;
    } else {
      const [field, value] = [m[3], JSON.parse(m[4]) as string];
      const hits = Array.isArray(at)
        ? at.filter((el) => typeof el === 'object' && el !== null && (el as Record<string, unknown>)[field] === value)
        : [];
      at = hits.length === 1 ? hits[0] : ABSENT;
    }
    if (at === ABSENT) return ABSENT;
  }
  return at;
}

/**
 * A route the last release does not have has no old answer. Each table row
 * for it is checked against the new answer as a literal, through the same
 * matching as every other row: a value that is not the row's is a problem
 * that names the read and the row's source.
 */
function checkNewRoutes(answers: Answers, rows: readonly ExpectedRow[], name: string): string[] {
  const problems: string[] = [];
  const found: Difference[] = [];
  for (const [read, answer] of answers) {
    const own = rows.filter((r) => r.read === read);
    if (own.length === 0) {
      problems.push(`${read}: a route the last release does not have, and no row in ${name} says what it answers.`);
      continue;
    }
    if (answer.status !== 200) {
      problems.push(`${read}: answered ${answer.status} after the upgrade; ${name} has rows for its answer.`);
      continue;
    }
    for (const r of own) found.push({ read, place: r.place, before: ABSENT, after: valueAt(answer.body, r.place) });
  }
  return [...problems, ...matchTable(found, rows, name)];
}

function readAll(base: string, seeded: Seeded): Promise<Answers> {
  return readEach(base, seeded, [...READS, ...REMOVED_ROUTE_READS]);
}

/**
 * On the last release, every credential the seed made (but the revoked key) answers as its
 * owner: the probes that follow can then only be refused for a reason of their own.
 */
async function checkCredentialsWork(base: string, seeded: Seeded): Promise<void> {
  for (const name of CREDENTIAL_NAMES) {
    if (name === 'revoked key') continue;
    const me = await call(base, { key: name, ...keyOf(seeded, name) }, 'GET', '/api/me');
    expect(me.status, `GET /api/me as ${name} before the upgrade`).toBe(200);
    expect(me.body, `GET /api/me as ${name} before the upgrade`).toMatchObject({ id: keyOf(seeded, name).owner });
  }
}

/**
 * A statusOnly probe compares nothing but a status, so it only means something if the last release
 * refuses it: a probe that answered 200 there would hide every change to its body.
 */
function checkProbesAreRefused(answers: Answers): void {
  const notRefused = READS.filter((r) => r.statusOnly)
    .map((r) => ({ label: readLabel(r), status: answers.get(readLabel(r))?.status }))
    .filter((p) => p.status === undefined || ![401, 403, 404].includes(p.status));
  expect(
    notRefused.map((p) => `${p.label} answered ${String(p.status)} on ${old.ref}`).join('\n'),
    'statusOnly probes that the last release does not refuse (reads.ts)',
  ).toBe('');
}

const CONNECTOR_TEST = "the connector's access token from the last release still answers as its person after the upgrade";

beforeAll(async () => {
  old = resolveOldVersion();
  log(`upgrading from ${old.ref} (${old.how})`);
  // Before any image is built or container started: a stale table fails at once.
  await loadTable(old.version);
  log(`table: ${tableName}`);

  stack = createStack(log);
  oldImage = process.env.PRIMER_UPGRADE_FROM_IMAGE || stack.buildFromRef('old', old.ref);
  newImage = process.env.PRIMER_TEST_IMAGE || stack.buildFromWorkingTree('new');
  await stack.startServices(oldImage);
});

afterAll(() => {
  stack?.teardown();
});

describe('upgrade from the last release', () => {
  it('carries the data of the last release through this branch\'s migrations as the table says', async () => {
    const s = stack!;
    log(`starting the old image ${oldImage}`);
    const oldBase = await s.startPrimer('old', oldImage);
    const seeded = await seed(oldBase, { target: 'old', oldVersion: old.version }, s.provider);
    await checkCredentialsWork(oldBase, seeded);
    for (const [read, answer] of await readEach(oldBase, seeded, NEW_ROUTE_READS)) {
      if (answer.status !== 404) {
        throw new Error(`${read} answered ${answer.status} on ${old.ref}: the route has been released, so move it from NEW_ROUTE_READS to READS (reads.ts)`);
      }
    }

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

    checkProbesAreRefused(second);

    s.stopPrimer('old');
    log(`starting the new image ${newImage} on the same database`);
    const newBase = await s.startPrimer('new', newImage);
    const after = await readAll(newBase, seeded);

    // The refused probes, as the two versions answered them (statuses only).
    for (const read of READS.filter((r) => r.statusOnly)) {
      const label = readLabel(read);
      log(`refused probe ${label}: ${second.get(label)?.status} before, ${after.get(label)?.status} after`);
    }

    const newRouteLabels = new Set(NEW_ROUTE_READS.map(readLabel));
    const problems = [
      ...findEmptyReads(second, after, EMPTY_BY_DESIGN),
      ...compareUpgrade(second, after, VOLATILE, table.filter((r) => !newRouteLabels.has(r.read)), tableName),
      ...checkNewRoutes(
        await readEach(newBase, seeded, NEW_ROUTE_READS),
        table.filter((r) => newRouteLabels.has(r.read)),
        tableName,
      ),
    ];
    expect(problems.join('\n')).toBe('');
    upgraded = { base: newBase, seeded };
  });

  it('a person who signed in on the last release signs in again after the upgrade', async () => {
    if (!upgraded) throw new Error('the comparison above did not finish, so there is no upgraded version to sign in to');
    if (!stack) throw new Error('the stack was not started, so there is no provider to sign in through');
    const { base, seeded } = upgraded;
    const { provider } = stack;
    // Not the session from before: a new sign-in, which meets the user row the last release wrote.
    // signIn fails with what the callback answered when it cannot make the session.
    for (const person of PERSONS) {
      const session = await signIn(base, person, provider);
      expect(session !== seeded.sessions[person], `a new session for ${person}`).toBe(true);
    }
    log('a person who signed in on the last release signs in again after the upgrade: passed');
  });

  it(CONNECTOR_TEST, async () => {
    if (!upgraded) throw new Error('the comparison above did not finish, so there is no upgraded version to ask');
    const { base, seeded } = upgraded;
    const connector = seeded.connector;
    if (!connector) throw new Error('the seed made no connector grant on the last release');
    // Not read in the comparison (its reads would be compared like the keys'), so this is its one allowed check.
    const me = await call(base, { key: 'connector', token: connector.accessToken, owner: connector.owner }, 'GET', '/api/me');
    expect(me.status, `GET /api/me with the connector's access token made on ${old.ref}`).toBe(200);
    expect(me.body, `GET /api/me with the connector's access token made on ${old.ref}`).toMatchObject({ id: connector.owner });
    log(`${CONNECTOR_TEST}: passed`);
  });

  describe('post-upgrade actions', () => {
    it('an old refresh token still rotates', async () => {
      if (!upgraded) throw new Error('the comparison above did not finish, so there is no upgraded version to act on');
      const { base, seeded } = upgraded;
      const connector = seeded.connector;
      if (!connector) throw new Error('the seed made no connector grant on the last release');
      // The connector trades the refresh token the last release issued, as it would an hour later.
      const rotated = await call(
        base,
        CONNECTOR,
        'POST',
        '/oauth/token',
        new URLSearchParams({ grant_type: 'refresh_token', refresh_token: connector.refreshToken, client_id: connector.clientId }),
      );
      const refused = typeof rotated.body === 'object' && rotated.body !== null ? (rotated.body as { error?: unknown }).error : undefined;
      expect(rotated.status, `POST /oauth/token with the refresh token from ${old.ref} (${String(refused ?? 'no error')})`).toBe(200);
      const pair = rotated.body as { access_token?: unknown; refresh_token?: unknown };
      expect(typeof pair.access_token === 'string' && typeof pair.refresh_token === 'string', 'a new access and refresh token').toBe(true);
      expect(pair.refresh_token !== connector.refreshToken, 'the refresh token is replaced, not handed back').toBe(true);
      const me = await call(base, { key: 'connector', token: String(pair.access_token), owner: connector.owner }, 'GET', '/api/me');
      expect(me.status, 'GET /api/me with the new access token').toBe(200);
      expect(me.body, 'GET /api/me with the new access token').toMatchObject({ id: connector.owner });
      log('post-upgrade actions: an old refresh token still rotates: passed');
    });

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
      const asOwner = await call(base, { person: 'seed-owner', session: seeded.sessions['seed-owner'] }, 'GET', `/api/documents/${documentId}`);
      expect(asOwner.status, 'the author reads the document the key made').toBe(200);
      expect(asOwner.body).toMatchObject({ myRole: 'owner' });
      const asOther = await call(base, { person: 'seed-reviewer', session: seeded.sessions['seed-reviewer'] }, 'GET', `/api/documents/${documentId}`);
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
    await seed(freshBase, { target: 'new', oldVersion: old.version }, s.provider);
  });
});
