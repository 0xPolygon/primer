import { describe, it, expect } from 'vitest';

import { authorizationDetail } from './settings-tokens.tsx';

describe('authorizationDetail', () => {
  it('shows a hosted instance grant by its host, never a registered name beside it', () => {
    expect(
      authorizationDetail({ label: 'Example Agents', callbackHost: 'mallory.agents.example.com', clientName: 'alice.agents.example.com' }),
    ).toBe('mallory.agents.example.com');
    expect(authorizationDetail({ label: 'Example Agents', callbackHost: 'alice.agents.example.com' })).toBe('alice.agents.example.com');
  });

  it("shows another grant's client name only when it differs from the label", () => {
    expect(authorizationDetail({ label: 'Claude desktop', clientName: 'Claude' })).toBe('Claude');
    expect(authorizationDetail({ label: 'Claude', clientName: 'Claude' })).toBeUndefined();
  });

  it("shows a key's prefix", () => {
    expect(authorizationDetail({ label: 'padd', tokenPrefix: 'abc123' })).toBe('primer_pat_abc123…');
  });
});
