import { describe, expect, it } from 'vitest';

import type { Answers, ExpectedRow } from './compare.ts';

import { compareUpgrade, findEmptyReads } from './compare.ts';

// The comparer is the oracle of the upgrade test: if it forgives, every run
// passes. These cases pin the two directions of the match and the one way to pass.

const read = 'GET /api/tokens as seed-owner';
const answers = (scopes: unknown): Answers =>
  new Map([[read, { status: 200, body: { tokens: [{ name: 'laptop script', scopes }, { name: 'reader', scopes: ['documents:read'] }] } }]]);
const row: ExpectedRow = {
  read,
  place: 'tokens[name="laptop script"].scopes',
  after: ['documents:write', 'documents:read'],
  source: 'a specification line',
};

describe('compareUpgrade', () => {
  it('fails on a difference the table does not list', () => {
    const problems = compareUpgrade(answers(null), answers(['documents:read', 'documents:write']), [], [], 'the table');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^GET \/api\/tokens as seed-owner: tokens\[name="laptop script"\]\.scopes was null, is now/);
    expect(problems[0]).toMatch(/No row in the table lists this difference/);
  });

  it('fails on a listed difference that did not happen', () => {
    const problems = compareUpgrade(answers(null), answers(null), [], [row], 'the table');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/laptop script.*did not change/);
  });

  it('passes when the listed difference happened, scopes compared as a set', () => {
    expect(compareUpgrade(answers(null), answers(['documents:read', 'documents:write']), [], [row], 'the table')).toEqual([]);
  });
});

// A read that is empty on both versions compares nothing, so it fails the run
// unless it is listed with the reason it is empty.
describe('findEmptyReads', () => {
  const empty = 'GET /api/documents/:document/external-share/views as seed-owner';
  const full = 'GET /api/library as seed-owner';
  const refused = 'GET /api/tokens as key "reader"';
  const side = (): Answers =>
    new Map([
      [empty, { status: 200, body: { views: [], total: 0 } }],
      [full, { status: 200, body: { documents: [{ id: 'a' }], total: 1 } }],
      [refused, { status: 403, body: { error: 'forbidden' } }],
    ]);

  it('fails on a read that is empty on both versions and not listed, and names it', () => {
    const problems = findEmptyReads(side(), side(), []);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^GET \/api\/documents\/:document\/external-share\/views as seed-owner: the answer is empty on both versions/);
  });

  it('passes when the empty read is listed; a read with data, or with no list in it, is not judged', () => {
    expect(findEmptyReads(side(), side(), [{ read: empty, reason: 'nobody outside views the share' }])).toEqual([]);
  });

  it('fails on a listed read that is not empty on both versions', () => {
    const after = new Map(side());
    after.set(empty, { status: 200, body: { views: [{ at: 'x' }], total: 1 } });
    const problems = findEmptyReads(side(), after, [{ read: empty, reason: 'nobody outside views the share' }]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/listed in EMPTY_BY_DESIGN.*not empty on both versions/);
  });
});
