import { describe, expect, it } from 'vitest';

import { AuthStateCookie } from './auth.js';
import { ReturnTo } from './reads.js';

describe('ReturnTo', () => {
  it('keeps a same-origin path and turns anything else into /', () => {
    const cases: Array<[unknown, string]> = [
      ['/d/1?x=2#c', '/d/1?x=2#c'],
      ['/\\evil.example', '/'],
      ['//evil.example', '/'],
      ['javascript:alert(1)', '/'],
      ['https://evil.example', '/'],
      ['/.//evil.example', '/'],
      ['/%2e//evil.example', '/'],
      ['/a/..//evil.example', '/'],
      ['/d/1\tx', '/'],
      ['/d/1\nx', '/'],
      ['/d/1\x7fx', '/'],
      [undefined, '/']
    ];
    for (const [value, expected] of cases) {
      expect(ReturnTo.parse(value), JSON.stringify(value)).equal(expected);
    }
  });
});

describe('AuthStateCookie', () => {
  it('checks returnTo the same way and keeps the other fields', () => {
    const cookie = AuthStateCookie.parse({
      state: 's',
      nonce: 'n',
      codeVerifier: 'v',
      returnTo: '/\\evil.example'
    });
    expect(cookie).deep.equal({ state: 's', nonce: 'n', codeVerifier: 'v', returnTo: '/' });
  });
});
