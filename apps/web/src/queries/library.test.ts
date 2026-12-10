import { describe, it, expect } from 'vitest';
import type { LibraryResponse } from '@polygonlabs/primer-api-types';
import { withPresent } from './library.ts';

describe('withPresent', () => {
  it('reads a document without `present` (an older server) as nobody here', () => {
    const old = { documents: [{ id: 'd1' }] } as unknown as LibraryResponse;
    expect(withPresent(old).documents[0]?.present).toEqual([]);
  });
});
