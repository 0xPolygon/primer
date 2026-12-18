import { describe, expect, it } from 'vitest';
import { compareUpgrade, type Answers, type ExpectedRow } from './compare.ts';

// The comparer is the oracle of the upgrade test: if it forgives, every run
// passes. These cases pin the two directions of the match and the one way to pass.

const read = 'GET /api/tokens as mock-user-1';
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
    expect(problems[0]).toMatch(/^GET \/api\/tokens as mock-user-1: tokens\[name="laptop script"\]\.scopes was null, is now/);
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
