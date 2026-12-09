import { describe, it, expect } from 'vitest';
import { becameVisible, VERSIONS_POLL_INTERVAL_MS } from './visibility.ts';

describe('VERSIONS_POLL_INTERVAL_MS', () => {
  it('keeps the 30-second visible-tab refresh of the version list', () => {
    expect(VERSIONS_POLL_INTERVAL_MS).toBe(30_000);
  });
});

describe('becameVisible', () => {
  it('is true on the hidden → visible transition', () => {
    expect(becameVisible(true, false)).toBe(true);
  });

  it('is false when already visible', () => {
    expect(becameVisible(false, false)).toBe(false);
  });

  it('is false on the visible → hidden transition', () => {
    expect(becameVisible(false, true)).toBe(false);
  });

  it('is false when staying hidden', () => {
    expect(becameVisible(true, true)).toBe(false);
  });
});
