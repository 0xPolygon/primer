import { describe, expect, it } from 'vitest';

import { decodeScopes } from '../src/index.ts';

// The one rule for reading a stored credential's scopes. A defect here either
// grants a credential access it was never given (an unknown or unsorted name
// kept) or reads a malformed value as access instead of nothing, which the
// bearer resolvers refuse.
describe('decodeScopes', () => {
  it('keeps recognised scopes in canonical order and drops the rest', () => {
    expect(decodeScopes(['users:read', 'documents:read', 'users:read', 'decide'])).toEqual([
      'documents:read',
      'users:read',
    ]);
  });

  it.each([[null], [[]], [['bogus']], ['documents:read']])('reads %j as nothing', (raw) => {
    expect(decodeScopes(raw)).toEqual([]);
  });
});
