import { describe, expect, it } from 'vitest';
import { ROUTE_SCOPES, SESSION_ONLY } from '../../src/auth/scopes.ts';
import { NEW_ROUTE_READS, NOT_READ, READS } from './reads.ts';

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
const ALL_READS = [...READS, ...NEW_ROUTE_READS];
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
    const both = NOT_READ.filter((r) => readShapes.has(shape(r.route))).map((r) => r.route);
    expect(both.join('\n'), 'routes both read and listed in NOT_READ').toBe('');
  });

  it('gives every NOT_READ entry a reason', () => {
    const bare = NOT_READ.filter((r) => r.reason.trim() === '').map((r) => r.route);
    expect(bare.join('\n'), 'NOT_READ entries with no reason').toBe('');
  });
});
