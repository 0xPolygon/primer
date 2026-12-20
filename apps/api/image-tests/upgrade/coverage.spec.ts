import { describe, expect, it } from 'vitest';

import { ROUTE_SCOPES, SESSION_ONLY } from '../../src/auth/scopes.ts';
import { NEW_ROUTE_READS, NO_SUCH_ID, NOT_READ, READS, readLabel } from './reads.ts';
import { CREDENTIAL_NAMES, PEOPLE_AND_STATES } from './seed.ts';

// A GET route nobody reads back cannot show what a migration did to its rows.
// This needs no Docker: every GET route that scopes.ts lists (the table the
// server itself requires every route to be in) is either read by the upgrade
// test (reads.ts: READS, or NEW_ROUTE_READS for a route the last release does
// not have) or in NOT_READ with a reason, so a new GET route has to be decided
// when it is added.

/** `/api/documents/:docId/versions` and `/api/documents/:document/versions` are the same route. */
function shape(route: string): string {
  return route.replace(/\?.*$/, '').replace(/:[A-Za-z]+/g, ':_');
}

const getRoutes = [...ROUTE_SCOPES, ...SESSION_ONLY].filter((r) => r.method === 'GET').map((r) => `GET ${r.path}`);
const allRoutes = [...ROUTE_SCOPES, ...SESSION_ONLY].map((r) => `${r.method} ${r.path}`);
// The writes in the read list are probes of a refusal, not reads of a route's rows.
const ALL_READS = [...READS, ...NEW_ROUTE_READS].filter((r) => r.method === undefined);
const WRITE_PROBES = READS.filter((r) => r.method !== undefined);
const readShapes = new Set(ALL_READS.map((r) => shape(`GET ${r.path}`)));
const notReadShapes = new Set(NOT_READ.map((r) => shape(r.route)));

describe('GET routes and the upgrade test', () => {
  it('reads every GET route back, or says why not', () => {
    const missing = getRoutes.filter((r) => !readShapes.has(shape(r)) && !notReadShapes.has(shape(r)));
    expect(missing.join('\n'), 'GET routes that are neither in READS nor in NOT_READ (reads.ts)').toBe('');
  });

  it('names only routes that exist, and no route in both lists', () => {
    const known = new Set(getRoutes.map(shape));
    const unknown = [
      ...ALL_READS.map((r) => `READS: GET ${r.path}`).filter((r) => !known.has(shape(r.replace('READS: ', '')))),
      ...NOT_READ.map((r) => `NOT_READ: ${r.route}`).filter((r) => !known.has(shape(r.replace('NOT_READ: ', '')))),
    ];
    expect(unknown.join('\n'), 'entries that name no GET route in scopes.ts').toBe('');
    const knownAll = new Set(allRoutes.map(shape));
    const unknownWrites = WRITE_PROBES.map((r) => `${r.method ?? 'GET'} ${r.path.replace(NO_SUCH_ID, ':_')}`).filter((r) => !knownAll.has(shape(r)));
    expect(unknownWrites.join('\n'), 'write probes that name no route in scopes.ts').toBe('');
    const both = NOT_READ.filter((r) => readShapes.has(shape(r.route))).map((r) => r.route);
    expect(both.join('\n'), 'routes both read and listed in NOT_READ').toBe('');
  });

  it('gives every NOT_READ entry a reason', () => {
    const bare = NOT_READ.filter((r) => r.reason.trim() === '').map((r) => r.route);
    expect(bare.join('\n'), 'NOT_READ entries with no reason').toBe('');
  });

  // A credential that is never shown refused cannot show that it gained access. The refusal is read
  // for its status only (reads.ts: statusOnly); the run checks the last release does refuse it.
  it('gives every credential the seed holds a probe that it is refused', () => {
    const probed = new Set<string>();
    for (const r of READS) if (r.statusOnly && typeof r.as !== 'string') probed.add(r.as.key);
    const bare = CREDENTIAL_NAMES.filter((name) => !probed.has(name));
    expect(bare.join('\n'), 'credentials with no statusOnly read (reads.ts)').toBe('');
  });

  // A person with no access, or a state that shuts one out, that is never shown refused cannot show
  // that it let someone in. Each is read for its status only, and the run checks the last release refuses it.
  it('gives every person without access and every state that shuts one out a probe that is refused', () => {
    const probed = new Set<string>();
    for (const r of READS) if (r.statusOnly && r.covers !== undefined) probed.add(r.covers);
    const bare = PEOPLE_AND_STATES.filter((name) => !probed.has(name));
    expect(bare.join('\n'), 'people and states with no statusOnly read (reads.ts: covers)').toBe('');
  });

  // The answers are kept by label, so a read listed twice would be one read, and a probe would hide.
  it('lists each read once', () => {
    const labels = [...READS, ...NEW_ROUTE_READS].map(readLabel);
    const twice = labels.filter((l, i) => labels.indexOf(l) !== i);
    expect(twice.join('\n'), 'reads listed more than once (reads.ts)').toBe('');
  });
});
