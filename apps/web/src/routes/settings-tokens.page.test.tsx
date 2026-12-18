// @vitest-environment jsdom
//
// The personal key form offers a Full access switch to a person and none to a
// service account, where no single key holds full access (D11; the server refuses
// one regardless). The page learns which it is from /api/me.
//
// A service account card offers the create-key form only where the list response
// says an admin may mint a key for it (canMintKeys); the page does not decide that.
import { describe, it, expect, afterEach } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MeResponse, ServiceAccountSummary } from '@polygonlabs/primer-api-types';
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

async function renderPageFor(me: MeResponse, serviceAccounts: ServiceAccountSummary[] = []): Promise<HTMLElement> {
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/api/me')) return json(me);
    if (url.endsWith('/api/authorizations')) return json({ authorizations: [] });
    if (url.endsWith('/api/service-accounts')) return json({ serviceAccounts });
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
  while (me.isAdmin && qc.getQueryData(['service-accounts']) === undefined) {
    if (Date.now() > deadline) throw new Error('/api/service-accounts never answered');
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

describe('the personal key form expiry', () => {
  const expiryOf = (page: HTMLElement) => page.querySelector<HTMLSelectElement>('select[aria-label="Expires"]')?.value;

  it('preselects 90 days for a person', async () => {
    expect(expiryOf(await renderPageFor(person))).toBe('90d');
  });

  it('preselects never for a service account, whose own key has no default expiry (D5)', async () => {
    expect(expiryOf(await renderPageFor({ ...person, id: 'service-bot', isServiceAccount: true }))).toBe('never');
  });
});

describe('a service account card', () => {
  const admin: MeResponse = { ...person, id: 'a1', isAdmin: true };
  const account = (id: string, name: string, canMintKeys: boolean): ServiceAccountSummary => ({
    id,
    name,
    email: `${id}@service-accounts.invalid`,
    createdAt: '2026-01-01T00:00:00.000Z',
    canMintKeys,
    tokens: [],
  });
  const keyFormFor = (page: HTMLElement, slug: string) =>
    page.querySelector(`input[placeholder="Token name, e.g. ${slug}-production"]`);

  it('shows the create-key form where the server says a key can be minted', async () => {
    const page = await renderPageFor(admin, [account('service-glean', 'Glean', true)]);
    expect(keyFormFor(page, 'glean')).not.toBeNull();
    expect(page.textContent).toContain('Create one to connect Glean');
  });

  it('shows no form, and says the keys are made in its own session, where the server says it cannot', async () => {
    const page = await renderPageFor(admin, [account('idp-sub-claimed', 'Claimed', false)]);
    expect(keyFormFor(page, 'idp-sub-claimed')).toBeNull();
    expect(page.textContent).not.toContain('Create one to connect');
    expect(page.textContent).toContain('This account makes its keys in its own session.');
  });
});
