import type {Root} from 'react-dom/client';

import { act, createElement } from 'react';
import { createRoot  } from 'react-dom/client';
// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';

import type { ProvenanceDTO } from '@polygonlabs/primer-api-types';

import { AuthorName } from './AuthorName.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = '';
});

function render(name: string, via: ProvenanceDTO | null): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(createElement(AuthorName, { name, via, className: '' })));
  return host;
}

describe('AuthorName', () => {
  it('keeps the principal whole, first, and untruncated beside a 64-character agent label', () => {
    const agent = 'A'.repeat(64);
    const host = render('Ada Lovelace', {
      kind: 'api_key',
      authId: 'k1',
      label: 'padd',
      agent: { id: 'researcher', label: agent },
    });
    const principal = host.querySelector('[data-principal]')!;
    expect(principal.textContent).toBe('Ada Lovelace');
    expect(principal.className).not.toMatch(/truncate|overflow|ellipsis/);
    expect(principal.className).toContain('shrink-0');
    expect(host.textContent!.indexOf('Ada Lovelace')).toBe(0);

    const via = host.querySelector('[data-via]')!;
    expect(via.textContent).toBe(`via padd, agent ${agent}`);
    expect(via.className).toContain('truncate');
  });

  it('shows the principal alone for a session write', () => {
    const host = render('Ada Lovelace', { kind: 'session', authId: null, label: null, agent: null });
    expect(host.textContent).toBe('Ada Lovelace');
    expect(host.querySelector('[data-via]')).toBeNull();
  });
});
