// @vitest-environment jsdom
//
// The personal key form offers a Full access switch to a person and none to a
// service account, where no single key holds full access (D11; the server refuses
// one regardless). The page learns which it is from /api/me.
import { describe, it, expect, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MeResponse } from '@polygonlabs/primer-api-types';
import { TokenSettingsPage } from './settings-tokens.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const realFetch = globalThis.fetch;
let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  globalThis.fetch = realFetch;
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

async function renderPageFor(me: MeResponse): Promise<HTMLElement> {
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/api/me')) return json(me);
    if (url.endsWith('/api/authorizations')) return json({ authorizations: [] });
    return new Response('not found', { status: 404 });
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(QueryClientProvider, { client: qc }, createElement(TokenSettingsPage)));
  });
  // Absence is only meaningful once /api/me has answered.
  const deadline = Date.now() + 2000;
  while (qc.getQueryData(['me']) === undefined) {
    if (Date.now() > deadline) throw new Error('/api/me never answered');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  // Let the render that follows the answer settle.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  return container;
}

const person: MeResponse = { id: 'p1', email: 'p@polygon.technology', displayName: 'Pat', isAdmin: false, isServiceAccount: false };

describe('the personal key form', () => {
  it('offers the Full access switch to a person', async () => {
    const page = await renderPageFor(person);
    expect(page.querySelector('input[role="switch"]')).not.toBeNull();
  });

  it('offers none to a service account', async () => {
    const page = await renderPageFor({ ...person, id: 'service-bot', isServiceAccount: true });
    expect(page.textContent).toContain('Permissions');
    expect(page.querySelector('input[role="switch"]')).toBeNull();
  });
});
