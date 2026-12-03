import { describe, it, expect } from 'vitest';
import { fragmentIdFromHash, MAX_FRAGMENT_ID_LENGTH } from './docFragment.ts';

describe('fragmentIdFromHash', () => {
  it('returns null when there is no anchor', () => {
    expect(fragmentIdFromHash(undefined)).toBeNull();
    expect(fragmentIdFromHash(null)).toBeNull();
    expect(fragmentIdFromHash('')).toBeNull();
    expect(fragmentIdFromHash('#')).toBeNull();
    expect(fragmentIdFromHash('#   ')).toBeNull();
  });

  it('strips the leading hash and keeps ordinary heading ids', () => {
    expect(fragmentIdFromHash('#introduction')).toBe('introduction');
    expect(fragmentIdFromHash('#section-2.1')).toBe('section-2.1');
    expect(fragmentIdFromHash('#thread-safety')).toBe('thread-safety');
    expect(fragmentIdFromHash('risk-factors')).toBe('risk-factors');
  });

  it('decodes percent-encoded ids', () => {
    expect(fragmentIdFromHash('#%E2%9C%93-done')).toBe('✓-done');
    expect(fragmentIdFromHash('#a%20b')).toBe('a b');
  });

  it('rejects malformed, overlong, and control-character ids', () => {
    expect(fragmentIdFromHash('#%E0%A4%A')).toBeNull(); // bad escape
    expect(fragmentIdFromHash('#' + 'x'.repeat(MAX_FRAGMENT_ID_LENGTH + 1))).toBeNull();
    expect(fragmentIdFromHash('#a\u0000b')).toBeNull();
    expect(fragmentIdFromHash('#a\u001fb')).toBeNull();
  });

  it('leaves thread deep links to the comment sidebar', () => {
    expect(
      fragmentIdFromHash('#thread-3f7c2b1e-9a4d-4c8e-8b2f-1d5a6e7f8a9b'),
    ).toBeNull();
    expect(
      fragmentIdFromHash('#THREAD-3F7C2B1E-9A4D-4C8E-8B2F-1D5A6E7F8A9B'),
    ).toBeNull();
    // Only the exact uuid shape is a thread link; a heading id is not.
    expect(fragmentIdFromHash('#thread-abc')).toBe('thread-abc');
  });

  it('keeps ids at the boundary', () => {
    const id = 'x'.repeat(MAX_FRAGMENT_ID_LENGTH);
    expect(fragmentIdFromHash('#' + id)).toBe(id);
  });
});
