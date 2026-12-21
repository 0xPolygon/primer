import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, it, expect } from 'vitest';

import type {AppVariables} from '../app.ts';

import { createApp  } from '../app.ts';
import { db } from '../db/client.ts';
import { sessions, users } from '../db/schema.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { getTestDatabase } from '../testing/database.ts';
import { mockMultiResolver, makeOktaResolver, MOCK_USER } from './resolver.ts';
import { createSession, SESSION_TTL_MS } from './session.ts';

function makeReq(cookieHeader?: string) {
  const app = new Hono<{ Variables: AppVariables }>();
  const captured: { user: string | null } = { user: null };
  let resolverUnderTest: ReturnType<typeof makeOktaResolver>;
  app.get('/test', async (c) => {
    const user = await resolverUnderTest(c);
    captured.user = user?.id ?? null;
    return c.text('ok');
  });
  return {
    async run(resolver: ReturnType<typeof makeOktaResolver>) {
      resolverUnderTest = resolver;
      await app.request('/test', {
        headers: cookieHeader ? { cookie: cookieHeader } : {},
      });
      return captured.user;
    },
  };
}

describe('oktaResolver (real path via lookupSession)', () => {
  it('returns null when no cookie is present', async () => {
    const resolver = makeOktaResolver({ cookieName: 'primer_sid', db: getTestDatabase() });
    const got = await makeReq().run(resolver);
    expect(got).toBeNull();
  });

  it('returns null when the cookie does not match a session', async () => {
    const resolver = makeOktaResolver({ cookieName: 'primer_sid', db: getTestDatabase() });
    const got = await makeReq('primer_sid=does-not-exist').run(resolver);
    expect(got).toBeNull();
  });

  it('returns the user when the cookie matches a live session', async () => {
    const userId = `user-resolver-${Math.random().toString(36).slice(2, 8)}`;
    await db.insert(users).values({
      id: userId,
      email: `${userId}@p.t`,
      displayName: userId,
    });
    const { id } = await createSession({ sessions: getTestDatabase().sessions, userId, userAgent: null });

    const resolver = makeOktaResolver({ cookieName: 'primer_sid', db: getTestDatabase() });
    const got = await makeReq(`primer_sid=${id}`).run(resolver);
    expect(got).toBe(userId);
  });
});

describe('a sliding session keeps its cookie', () => {
  it('re-sends the cookie with a fresh Max-Age when the session slides, and not otherwise', async () => {
    const userId = `user-slide-${Math.random().toString(36).slice(2, 8)}`;
    await db.insert(users).values({ id: userId, email: `${userId}@p.t`, displayName: userId });
    const root = await mkdtemp(join(tmpdir(), 'primer-slide-'));
    try {
      const app = createApp(testAppDeps({
        storage: new FilesystemStorage(root),
        notifier: new NoopNotifier(),
        userResolver: makeOktaResolver({ cookieName: 'primer_sid', db: getTestDatabase() }),
      }));
      const { id: freshId } = await createSession({ sessions: getTestDatabase().sessions, userId, userAgent: null });
      const fresh = await app.request('/api/me', { headers: { cookie: `primer_sid=${freshId}` } });
      expect(fresh.status).toBe(200);
      expect(fresh.headers.get('set-cookie')).toBeNull();

      // A separate session, so the fresh request's background touch can't race this one.
      // Logged in 12 days ago: 2 days left, inside the slide threshold.
      const { id } = await createSession({ sessions: getTestDatabase().sessions, userId, userAgent: null });
      await db.update(sessions).set({ expiresAt: new Date(Date.now() + 2 * 24 * 3600_000) }).where(eq(sessions.id, id));
      const slid = await app.request('/api/me', { headers: { cookie: `primer_sid=${id}` } });
      expect(slid.status).toBe(200);
      const cookie = slid.headers.get('set-cookie') ?? '';
      expect(cookie).toContain(`primer_sid=${id}`);
      const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)?.[1]);
      expect(maxAge).toBeGreaterThan(SESSION_TTL_MS / 1000 - 60);
      expect(maxAge).toBeLessThanOrEqual(SESSION_TTL_MS / 1000);
      expect(cookie).toContain('HttpOnly');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('mockMultiResolver', () => {
  it('returns MOCK_USER when no header is set', async () => {
    const app = new Hono<{ Variables: AppVariables }>();
    let captured: string | null = null;
    app.get('/test', async (c) => {
      const user = await mockMultiResolver(c);
      captured = user?.id ?? null;
      return c.text('ok');
    });
    await app.request('/test');
    expect(captured).toBe(MOCK_USER.id);
  });

  it('returns the synthesized user for an explicit header', async () => {
    const app = new Hono<{ Variables: AppVariables }>();
    let captured: { id: string; email: string; displayName: string } | null = null;
    app.get('/test', async (c) => {
      const user = await mockMultiResolver(c);
      captured = user;
      return c.text('ok');
    });
    await app.request('/test', { headers: { 'x-mock-user-id': 'mock-user-2' } });
    const c = captured as { id: string; email: string; displayName: string } | null;
    expect(c?.id).toBe('mock-user-2');
    expect(c?.email).toBe('mock-user-2@polygon.technology');
    expect(c?.displayName).toBe('mock-user-2');
  });
});
