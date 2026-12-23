import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { seedSessionRow, seedUserRow } from '@primer/db/testing';
import { afterEach, beforeEach, expect } from 'vitest';

import { createApp } from '../../app.ts';
import { NoopNotifier } from '../../notifications/notifier.ts';
import { FilesystemStorage } from '../../storage/filesystem.ts';
import { testAppDeps } from '../../test/appDeps.ts';
import { getTestDatabase } from '../../testing/database.ts';
import { composeResolvers, makeBearerResolver } from '../bearer.ts';
import { makeOktaResolver } from '../resolver.ts';
import { makeOAuthBearerResolver } from './bearer.ts';

const db = getTestDatabase();

export const ISSUER = 'http://localhost:5173';
export const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
export const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

export type App = ReturnType<typeof createApp>;

/** The production resolver chain: OAuth, then keys, then the session. */
export async function withApp<T>(fn: (app: App) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-oauth-e2e-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: composeResolvers(
        makeOAuthBearerResolver({ db: getTestDatabase() }),
        makeBearerResolver({ db: getTestDatabase() }),
        makeOktaResolver({ cookieName: 'primer_sid', db: getTestDatabase() }),
      ),
      authBaseUrl: ISSUER,
    }));
    return await fn(app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function seedSession(): Promise<{ userId: string; sid: string; email: string }> {
  const userId = `u-${randomBytes(4).toString('hex')}`;
  const email = `${userId}@x.test`;
  await seedUserRow({ database: db, id: userId, email, displayName: userId });
  const sid = `s-${randomBytes(16).toString('hex')}`;
  await seedSessionRow({ database: db, id: sid, userId, expiresAt: new Date(Date.now() + 24 * 3600 * 1000) });
  return { userId, sid, email };
}

export async function register(app: App, body: Record<string, unknown>): Promise<string> {
  const res = await app.request('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

export function token(app: App, fields: Record<string, string>) {
  return app.request('/oauth/token', { method: 'POST', headers: FORM, body: new URLSearchParams(fields).toString() });
}

/** Consents from the page's form; `fields` are the ticked bundles, label, decision. */
export async function consent(app: App, page: Response, sid: string, action: string, fields: [string, string][]) {
  expect(page.status).toBe(200);
  const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())?.[1] ?? '';
  return app.request(action, {
    method: 'POST',
    headers: { ...FORM, cookie: `primer_sid=${sid}` },
    body: new URLSearchParams([['csrf', csrf], ...fields]).toString(),
  });
}

export const PLATFORM_ENV = {
  OAUTH_PLATFORM_DOMAIN: 'agents.example.com',
  OAUTH_PLATFORM_NAME: 'Example Agents',
  OAUTH_PLATFORM_CALLBACK_PATH: '/primer/callback',
};

/** Sets the hosted platform variables for the tests in this block (`on`), or clears them. */
export function withHostedPlatform(on = true): void {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const [k, v] of Object.entries(PLATFORM_ENV)) {
      saved[k] = process.env[k];
      if (on) process.env[k] = v;
      else delete process.env[k];
    }
  });
  afterEach(() => {
    for (const k of Object.keys(PLATFORM_ENV)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}
