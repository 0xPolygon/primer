import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect, beforeEach } from 'vitest';

import type { ApiTokenSummary, ApiTokensListResponse } from '@polygonlabs/primer-api-types';

import { CreateTokenResponse, FULL_ACCESS } from '@polygonlabs/primer-api-types';

import { createApp } from '../app.ts';
import { composeResolvers, makeBearerResolver } from '../auth/bearer.ts';
import { mockMultiResolver } from '../auth/resolver.ts';
import { generateToken } from '../auth/tokens.ts';
import { db } from '../db/client.ts';
import { apiTokens, users } from '../db/schema.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';
import { asUserJson } from '../test/harness.ts';
import { getTestDatabase } from '../testing/database.ts';

async function withApp<T>(fn: (app: ReturnType<typeof createApp>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-tokens-test-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: composeResolvers(makeBearerResolver({ db: getTestDatabase() }), mockMultiResolver),
    }));
    return await fn(app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Bearer-only variant — no mock fallback. Used to assert that a request with
 * a revoked bearer is truly rejected with 401, rather than silently falling
 * through to the mock resolver (which always synthesizes a user).
 */
async function withBearerOnlyApp<T>(
  fn: (app: ReturnType<typeof createApp>) => Promise<T>
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-tokens-bearer-test-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: makeBearerResolver({ db: getTestDatabase() }),
    }));
    return await fn(app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function seedUser(
  id: string = `tokens-user-${Math.random().toString(36).slice(2, 8)}`
): Promise<string> {
  await db.insert(users).values({
    id,
    email: `${id}@polygon.technology`,
    displayName: id,
  });
  return id;
}

interface SeedTokenOpts {
  userId: string;
  name?: string;
  expiresAt?: Date | null;
  revokedAt?: Date | null;
  createdAt?: Date;
  lastUsedAt?: Date | null;
}

async function seedToken(
  opts: SeedTokenOpts
): Promise<{ id: string; token: string; tokenPrefix: string }> {
  const id = uuidv7();
  const minted = generateToken();
  await db.insert(apiTokens).values({
    id,
    userId: opts.userId,
    name: opts.name ?? 'test token',
    tokenHash: minted.tokenHash,
    tokenPrefix: minted.tokenPrefix,
    scopes: ['documents:read'],
    expiresAt: opts.expiresAt === undefined ? null : opts.expiresAt,
    revokedAt: opts.revokedAt ?? null,
    ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
    ...(opts.lastUsedAt !== undefined ? { lastUsedAt: opts.lastUsedAt } : {}),
  });
  return { id, token: minted.token, tokenPrefix: minted.tokenPrefix };
}

beforeEach(async () => {
  // Clear api_tokens between tests for clean state.
  await db.delete(apiTokens);
});

describe('GET /api/tokens', () => {
  it("lists the caller's tokens with ApiTokenSummary shape, never including `token`", async () => {
    await withApp(async (app) => {
      const userId = await seedUser();
      // Simulate a device-issued token with ~90d expiry.
      const ninetyDays = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000);
      await seedToken({
        userId,
        name: 'device: my-laptop',
        expiresAt: ninetyDays,
      });
      // And a never-expiring token for the same user.
      await seedToken({
        userId,
        name: 'forever',
        expiresAt: null,
      });

      const res = await app.request('/api/tokens', { headers: asUserJson(userId) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as ApiTokensListResponse;
      expect(Array.isArray(body.tokens)).toBe(true);
      expect(body.tokens).toHaveLength(2);

      for (const row of body.tokens) {
        // ApiTokenSummary shape: exact keys, no `token` / `tokenHash`.
        const keys = Object.keys(row).sort();
        expect(keys).toEqual(
          [
            'id',
            'name',
            'tokenPrefix',
            'scopes',
            'createdAt',
            'lastUsedAt',
            'expiresAt',
            'revokedAt',
          ].sort()
        );
        expect((row as unknown as Record<string, unknown>).token).toBeUndefined();
        expect((row as unknown as Record<string, unknown>).tokenHash).toBeUndefined();
        expect(typeof row.id).toBe('string');
        expect(typeof row.name).toBe('string');
        expect(typeof row.tokenPrefix).toBe('string');
        expect(typeof row.createdAt).toBe('string');
      }

      const device = body.tokens.find((t) => t.name === 'device: my-laptop') as
        | ApiTokenSummary
        | undefined;
      expect(device).toBeDefined();
      expect(typeof device!.expiresAt).toBe('string');
      const forever = body.tokens.find((t) => t.name === 'forever') as
        | ApiTokenSummary
        | undefined;
      expect(forever).toBeDefined();
      expect(forever!.expiresAt).toBeNull();
    });
  });

  it("does NOT include another user's tokens", async () => {
    await withApp(async (app) => {
      const me = await seedUser();
      const other = await seedUser();
      await seedToken({ userId: me, name: 'mine' });
      await seedToken({ userId: other, name: 'theirs' });

      const res = await app.request('/api/tokens', { headers: asUserJson(me) });
      expect(res.status).toBe(200);
      const body = (await res.json()) as ApiTokensListResponse;
      expect(body.tokens).toHaveLength(1);
      expect(body.tokens[0].name).toBe('mine');
    });
  });
});

describe('DELETE /api/tokens/:id', () => {
  it('revokes own token, /api/me with that bearer subsequently 401s, revoked_at is set', async () => {
    const userId = await seedUser();
    const t = await seedToken({ userId, name: 'to-revoke' });

    // Bearer auth works before revoke. Use a bearer-only app so we know it's
    // actually the bearer resolver answering (not a mock fallback).
    await withBearerOnlyApp(async (app) => {
      const meBefore = await app.request('/api/me', {
        headers: { authorization: `Bearer ${t.token}` },
      });
      expect(meBefore.status).toBe(200);
    });

    // Revoke via the composed app — caller authenticates via x-mock-user-id.
    await withApp(async (app) => {
      const res = await app.request(`/api/tokens/${t.id}`, {
        method: 'DELETE',
        headers: asUserJson(userId),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean };
      expect(body.ok).toBe(true);
    });

    // Bearer no longer authenticates against a bearer-only app.
    await withBearerOnlyApp(async (app) => {
      const meAfter = await app.request('/api/me', {
        headers: { authorization: `Bearer ${t.token}` },
      });
      expect(meAfter.status).toBe(401);
    });

    // DB row has revoked_at set.
    const rows = await db.select().from(apiTokens).where(eq(apiTokens.id, t.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].revokedAt).not.toBeNull();
  });

  it("returns 404 (not 403) when deleting another user's token (no leak)", async () => {
    await withApp(async (app) => {
      const me = await seedUser();
      const other = await seedUser();
      const theirs = await seedToken({ userId: other, name: 'theirs' });

      const res = await app.request(`/api/tokens/${theirs.id}`, {
        method: 'DELETE',
        headers: asUserJson(me),
      });
      expect(res.status).toBe(404);

      // And the row is untouched.
      const rows = await db.select().from(apiTokens).where(eq(apiTokens.id, theirs.id));
      expect(rows).toHaveLength(1);
      expect(rows[0].revokedAt).toBeNull();
    });
  });

  it('returns 404 for unknown id', async () => {
    await withApp(async (app) => {
      const userId = await seedUser();
      const unknownId = uuidv7();
      const res = await app.request(`/api/tokens/${unknownId}`, {
        method: 'DELETE',
        headers: asUserJson(userId),
      });
      expect(res.status).toBe(404);
    });
  });

  it('is idempotent — second DELETE on already-revoked token still returns 200 for owner', async () => {
    await withApp(async (app) => {
      const userId = await seedUser();
      const t = await seedToken({ userId, name: 'twice' });

      const first = await app.request(`/api/tokens/${t.id}`, {
        method: 'DELETE',
        headers: asUserJson(userId),
      });
      expect(first.status).toBe(200);

      const rowsAfterFirst = await db.select().from(apiTokens).where(eq(apiTokens.id, t.id));
      const firstRevokedAt = rowsAfterFirst[0].revokedAt;
      expect(firstRevokedAt).not.toBeNull();

      const second = await app.request(`/api/tokens/${t.id}`, {
        method: 'DELETE',
        headers: asUserJson(userId),
      });
      expect(second.status).toBe(200);
      const body = (await second.json()) as { ok: boolean };
      expect(body.ok).toBe(true);

      // Still belongs to the caller, still revoked.
      const rowsAfterSecond = await db.select().from(apiTokens).where(eq(apiTokens.id, t.id));
      expect(rowsAfterSecond).toHaveLength(1);
      expect(rowsAfterSecond[0].userId).toBe(userId);
      expect(rowsAfterSecond[0].revokedAt).not.toBeNull();
    });
  });
});

describe('POST /api/tokens', () => {
  it('refuses a request without scopes; expiry defaults to 90 days, null means never; Full access holds every scope', async () => {
    const userId = await seedUser();
    await withApp(async (app) => {
      const post = (body: unknown) =>
        app.request('/api/tokens', { method: 'POST', headers: asUserJson(userId), body: JSON.stringify(body) });
      const none = await post({ name: 'a' });
      expect(none.status).toBe(400);
      expect(((await none.json()) as { error: string }).error).toBe('scopes_required');
      expect(await db.select().from(apiTokens).where(eq(apiTokens.userId, userId))).toHaveLength(0);

      const defaulted = ((await (await post({ name: 'd', scopes: ['read'] })).json()) as CreateTokenResponse).summary;
      const days = (Date.parse(defaulted.expiresAt!) - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(89.9);
      expect(days).toBeLessThanOrEqual(90);

      const full = await post({ name: 'b', scopes: 'full', expiresAt: null });
      expect(full.status).toBe(201);
      const summary = ((await full.json()) as CreateTokenResponse).summary;
      expect(summary.scopes).toEqual([...FULL_ACCESS]);
      expect(summary.expiresAt).toBeNull();

      expect((await post({ name: 'c', scopes: ['read'], expiresAt: '2001-01-01T00:00:00Z' })).status).toBe(400);
    });
  });

  it("gives a service account's own key no expiry unless one is asked for", async () => {
    const accountId = 'idp-sub-flagged-key';
    await db
      .insert(users)
      .values({ id: accountId, email: `${accountId}@polygon.technology`, displayName: accountId, isServiceAccount: true });
    await withApp(async (app) => {
      const post = (body: unknown) =>
        app.request('/api/tokens', { method: 'POST', headers: asUserJson(accountId), body: JSON.stringify(body) });

      const defaulted = await post({ name: 'own-key', scopes: ['read'] });
      expect(defaulted.status).toBe(201);
      expect(((await defaulted.json()) as CreateTokenResponse).summary.expiresAt).toBeNull();

      // Whoever creates it can still choose an expiry.
      const chosen = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const dated = ((await (await post({ name: 'dated-key', scopes: ['read'], expiresAt: chosen })).json()) as CreateTokenResponse).summary;
      expect(Date.parse(dated.expiresAt!)).toBe(Date.parse(chosen));
    });
  });

  it('mints a token with the expiry it asks for, returning the plaintext exactly once', async () => {
    const userId = await seedUser();
    let plaintext = '';

    await withApp(async (app) => {
      const res = await app.request('/api/tokens', {
        method: 'POST',
        headers: asUserJson(userId),
        body: JSON.stringify({
          name: '  claude-slack  ',
          scopes: ['read', 'write'],
          expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as CreateTokenResponse;

      expect(body.token.startsWith('primer_pat_')).toBe(true);
      plaintext = body.token;

      // Name is trimmed; the expiry is kept; bundles expand to fine scopes.
      expect(body.summary.name).toBe('claude-slack');
      const days = (Date.parse(body.summary.expiresAt!) - Date.now()) / 86_400_000;
      expect(days).toBeGreaterThan(89.9);
      expect(days).toBeLessThanOrEqual(90);
      expect(body.summary.scopes).toContain('documents:write');
      expect(body.summary.scopes).not.toContain('documents:delete');
      expect(body.summary.revokedAt).toBeNull();
      expect(body.summary.lastUsedAt).toBeNull();
      expect(body.token.includes(body.summary.tokenPrefix)).toBe(true);

      // Summary carries no secret material.
      const keys = Object.keys(body.summary).sort();
      expect(keys).toEqual(
        ['id', 'name', 'tokenPrefix', 'scopes', 'createdAt', 'lastUsedAt', 'expiresAt', 'revokedAt'].sort()
      );
      expect((body.summary as unknown as Record<string, unknown>).tokenHash).toBeUndefined();

      // The new token shows up in the list.
      const list = await app.request('/api/tokens', { headers: asUserJson(userId) });
      const listBody = (await list.json()) as ApiTokensListResponse;
      expect(listBody.tokens).toHaveLength(1);
      expect(listBody.tokens[0].id).toBe(body.summary.id);
    });

    // The minted token authenticates as its creator via the bearer resolver.
    await withBearerOnlyApp(async (app) => {
      const me = await app.request('/api/me', {
        headers: { authorization: `Bearer ${plaintext}` },
      });
      expect(me.status).toBe(200);
      const meBody = (await me.json()) as { id: string };
      expect(meBody.id).toBe(userId);
    });
  });

  it('rejects missing, empty, whitespace-only, and over-long names with 400', async () => {
    await withApp(async (app) => {
      const userId = await seedUser();
      const bodies = [
        JSON.stringify({}),
        JSON.stringify({ name: '' }),
        JSON.stringify({ name: '   ' }),
        JSON.stringify({ name: 'x'.repeat(101) }),
        JSON.stringify({ name: 42 }),
        'not-json',
      ];
      for (const body of bodies) {
        const res = await app.request('/api/tokens', {
          method: 'POST',
          headers: asUserJson(userId),
          body,
        });
        expect(res.status).toBe(400);
        const err = (await res.json()) as { error: string };
        expect(err.error).toBe('invalid_name');
      }
    });
  });

  it('expired keys do not count toward the active-token cap', async () => {
    await withApp(async (app) => {
      const userId = await seedUser();
      for (let i = 0; i < 25; i++) {
        await seedToken({ userId, name: `old${i}`, expiresAt: new Date(Date.now() - 1000) });
      }
      const res = await app.request('/api/tokens', {
        method: 'POST',
        headers: asUserJson(userId),
        body: JSON.stringify({ name: 'fresh', scopes: ['read'] }),
      });
      expect(res.status).toBe(201);
    });
  });

  it('enforces the active-token cap; revoked tokens do not count', async () => {
    await withApp(async (app) => {
      const userId = await seedUser();
      for (let i = 0; i < 25; i++) {
        await seedToken({ userId, name: `t${i}` });
      }

      const atCap = await app.request('/api/tokens', {
        method: 'POST',
        headers: asUserJson(userId),
        body: JSON.stringify({ name: 'one-too-many', scopes: ['read'] }),
      });
      expect(atCap.status).toBe(400);
      const err = (await atCap.json()) as { error: string };
      expect(err.error).toBe('token_limit');

      // Revoking one frees a slot.
      const list = await app.request('/api/tokens', { headers: asUserJson(userId) });
      const listBody = (await list.json()) as ApiTokensListResponse;
      const victim = listBody.tokens[0];
      await app.request(`/api/tokens/${victim.id}`, {
        method: 'DELETE',
        headers: asUserJson(userId),
      });

      const afterRevoke = await app.request('/api/tokens', {
        method: 'POST',
        headers: asUserJson(userId),
        body: JSON.stringify({ name: 'fits-now', scopes: ['read'] }),
      });
      expect(afterRevoke.status).toBe(201);
    });
  });
});

describe('POST /api/tokens: request bodies', () => {
  const INVALID_NAME = { error: 'invalid_name' };
  const SCOPES_REQUIRED = { error: 'scopes_required' };
  const INVALID_SCOPES = { error: 'invalid_scopes' };
  const INVALID_EXPIRY = { error: 'invalid_expiry' };
  const PAST = '2001-01-01T00:00:00Z';

  it('answers each refusal with its own body, checking the name, then the scopes, then the expiry', async () => {
    const userId = await seedUser();
    await withApp(async (app) => {
      const cases: [string, Record<string, string>][] = [
        ['not-json', INVALID_NAME],
        ['', INVALID_NAME],
        ['null', INVALID_NAME],
        ['[]', INVALID_NAME],
        ['"a name"', INVALID_NAME],
        ['5', INVALID_NAME],
        [JSON.stringify({ name: null, scopes: ['read'] }), INVALID_NAME],
        [JSON.stringify({ name: 'x'.repeat(101), scopes: ['read'] }), INVALID_NAME],
        [JSON.stringify({ name: ' ', scopes: 'bad', expiresAt: 5 }), INVALID_NAME],
        [JSON.stringify({ name: 'k' }), SCOPES_REQUIRED],
        [JSON.stringify({ name: 'k', expiresAt: 5 }), SCOPES_REQUIRED],
        [JSON.stringify({ name: 'k', scopes: null }), INVALID_SCOPES],
        [JSON.stringify({ name: 'k', scopes: 'read' }), INVALID_SCOPES],
        [JSON.stringify({ name: 'k', scopes: ['full'] }), INVALID_SCOPES],
        [JSON.stringify({ name: 'k', scopes: [] }), INVALID_SCOPES],
        [JSON.stringify({ name: 'k', scopes: ['read', 'admin'] }), INVALID_SCOPES],
        [JSON.stringify({ name: 'k', scopes: 'bad', expiresAt: 'bad' }), INVALID_SCOPES],
        [JSON.stringify({ name: 'k', scopes: ['read'], expiresAt: 5 }), INVALID_EXPIRY],
        [JSON.stringify({ name: 'k', scopes: ['read'], expiresAt: '' }), INVALID_EXPIRY],
        [JSON.stringify({ name: 'k', scopes: ['read'], expiresAt: 'next week' }), INVALID_EXPIRY],
        [JSON.stringify({ name: 'k', scopes: ['read'], expiresAt: PAST }), INVALID_EXPIRY],
        [JSON.stringify({ name: 'k', scopes: ['read'], expiresAt: {} }), INVALID_EXPIRY],
      ];
      for (const [body, expected] of cases) {
        const res = await app.request('/api/tokens', { method: 'POST', headers: asUserJson(userId), body });
        expect({ body, status: res.status, json: await res.json() }).toEqual({ body, status: 400, json: expected });
      }
      expect(await db.select().from(apiTokens).where(eq(apiTokens.userId, userId))).toHaveLength(0);
    });
  });

  it('trims the name before checking its length, and expands bundles to fine scopes', async () => {
    const userId = await seedUser();
    await withApp(async (app) => {
      const res = await app.request('/api/tokens', {
        method: 'POST',
        headers: asUserJson(userId),
        body: JSON.stringify({ name: `  ${'n'.repeat(100)}  `, scopes: ['documents:delete', 'read', 'users:read'] }),
      });
      expect(res.status).toBe(201);
      const { summary } = CreateTokenResponse.parse(await res.json());
      expect(summary.name).toBe('n'.repeat(100));
      expect(summary.scopes).toEqual(['documents:read', 'users:read', 'documents:delete']);
    });
  });

  it('reads the body as JSON without a JSON content type', async () => {
    const userId = await seedUser();
    await withApp(async (app) => {
      const res = await app.request('/api/tokens', {
        method: 'POST',
        headers: Object.fromEntries(Object.entries(asUserJson(userId)).filter(([key]) => key !== 'content-type')),
        body: new TextEncoder().encode(JSON.stringify({ name: 'raw', scopes: ['read'] })),
      });
      expect(res.status).toBe(201);
    });
  });
});
