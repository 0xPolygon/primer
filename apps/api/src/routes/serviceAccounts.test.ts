import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect, beforeEach } from 'vitest';

import type {
  ApiTokensListResponse,
  MeResponse,
  ServiceAccountsListResponse,
} from '@polygonlabs/primer-api-types';

import { API_TOKEN_SCOPES, CreateServiceAccountResponse, CreateTokenResponse } from '@polygonlabs/primer-api-types';

import { createApp } from '../app.ts';
import { parseAdminEmails } from '../auth/admin.ts';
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
import { createServiceAccount, mintServiceAccountToken } from './serviceAccounts.testlib.ts';
import {
  MAX_SERVICE_ACCOUNT_NAME_LENGTH,
  parseServiceAccountName,
  serviceAccountSlug,
} from './serviceAccounts.ts';

// mockMultiResolver synthesizes emails as `${id}@polygon.technology`.
const ADMIN_ID = 'admin-user';
const ADMIN_EMAIL = `${ADMIN_ID}@polygon.technology`;
const NON_ADMIN_ID = 'regular-user';

type App = ReturnType<typeof createApp>;

async function withApp<T>(fn: (app: App) => Promise<T>, adminEmails: string[] = [ADMIN_EMAIL]): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-service-accounts-test-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: composeResolvers(makeBearerResolver({ db: getTestDatabase() }), mockMultiResolver),
      adminEmails,
    }));
    return await fn(app);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Bearer-only variant: no mock fallback, so a dead bearer is truly a 401. */
async function withBearerOnlyApp<T>(fn: (app: App) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'primer-service-accounts-bearer-test-'));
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

async function whoami(token: string): Promise<{ status: number; me?: MeResponse }> {
  return withBearerOnlyApp(async (app) => {
    const res = await app.request('/api/me', { headers: { authorization: `Bearer ${token}` } });
    return res.ok ? { status: res.status, me: (await res.json()) as MeResponse } : { status: res.status };
  });
}

async function listAccounts(app: App): Promise<ServiceAccountsListResponse['serviceAccounts']> {
  const res = await app.request('/api/service-accounts', { headers: asUserJson(ADMIN_ID) });
  expect(res.status).toBe(200);
  return ((await res.json()) as ServiceAccountsListResponse).serviceAccounts;
}

beforeEach(async () => {
  await db.delete(apiTokens);
  // The admin needs a users row so personal-token mints satisfy the FK.
  await db
    .insert(users)
    .values({ id: ADMIN_ID, email: ADMIN_EMAIL, displayName: ADMIN_ID })
    .onConflictDoNothing();
});

describe('serviceAccountSlug / parseServiceAccountName', () => {
  it.each([
    ['Glean', 'glean'],
    ['Claude', 'claude'],
    ['Glean (Search)', 'glean-search'],
    ['  --My  AI_Tool--  ', 'my-ai-tool'],
    ['Café Bot', 'cafe-bot'],
    ['日本語', ''],
    ['!!!', ''],
  ])('%j → %j', (name, slug) => {
    expect(serviceAccountSlug(name)).toBe(slug);
  });

  it('caps the slug at 40 characters without a trailing hyphen', () => {
    const slug = serviceAccountSlug(`${'a'.repeat(39)} bcd`);
    expect(slug).toBe('a'.repeat(39));
  });

  it('trims the name and rejects empty, too long, non-string, and slug-less names', () => {
    expect(parseServiceAccountName('  Glean  ')).toEqual({ name: 'Glean', slug: 'glean' });
    expect(parseServiceAccountName('x'.repeat(MAX_SERVICE_ACCOUNT_NAME_LENGTH))).not.toBeNull();
    expect(parseServiceAccountName('x'.repeat(MAX_SERVICE_ACCOUNT_NAME_LENGTH + 1))).toBeNull();
    expect(parseServiceAccountName('   ')).toBeNull();
    expect(parseServiceAccountName('日本語')).toBeNull();
    expect(parseServiceAccountName(42)).toBeNull();
    expect(parseServiceAccountName(undefined)).toBeNull();
  });
});

describe('admin gate', () => {
  it('returns 403 for non-admins on every route', async () => {
    await withApp(async (app) => {
      const account = await createServiceAccount(app, ADMIN_ID, 'Glean');
      const { summary } = await mintServiceAccountToken(app, ADMIN_ID, account.id, ['documents:read']);
      const headers = asUserJson(NON_ADMIN_ID);
      const routes: [string, string, unknown?][] = [
        ['GET', '/api/service-accounts'],
        ['POST', '/api/service-accounts', { name: 'Sneaky' }],
        ['POST', `/api/service-accounts/${account.id}/tokens`, { name: 'nope', scopes: ['documents:read'] }],
        ['DELETE', `/api/service-accounts/${account.id}/tokens/${summary.id}`],
      ];
      for (const [method, path, body] of routes) {
        const res = await app.request(path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
        expect(((await res.json()) as { error: string }).error).toBe('forbidden');
      }

      // Nothing changed: one account, its one token still active.
      const accounts = await listAccounts(app);
      expect(accounts.map((a) => a.id)).toEqual([account.id]);
      expect(accounts[0].tokens.map((t) => t.revokedAt)).toEqual([null]);
    });
  });

  it('matches the allowlist case-insensitively via parseAdminEmails', async () => {
    await withApp(
      async (app) => {
        const res = await app.request('/api/service-accounts', { headers: asUserJson(ADMIN_ID) });
        expect(res.status).toBe(200);
      },
      parseAdminEmails('Admin-User@Polygon.Technology'),
    );
  });

  it('is unreachable for everyone when the allowlist is empty (fail closed)', async () => {
    await withApp(async (app) => {
      const res = await app.request('/api/service-accounts', { headers: asUserJson(ADMIN_ID) });
      expect(res.status).toBe(403);
    }, []);
  });
});

describe('POST /api/service-accounts', () => {
  it('creates a named service account with a stable id and no mailbox', async () => {
    await withApp(async (app) => {
      const res = await app.request('/api/service-accounts', {
        method: 'POST',
        headers: asUserJson(ADMIN_ID),
        body: JSON.stringify({ name: '  Glean  ' }),
      });
      expect(res.status).toBe(201);
      const { serviceAccount } = (await res.json()) as CreateServiceAccountResponse;
      expect(serviceAccount).toMatchObject({
        id: 'service-glean',
        name: 'Glean',
        email: 'service-glean@service-accounts.invalid',
        tokens: [],
        // An admin-created account is one whose keys an admin can mint; a client reads it from this response.
        canMintKeys: true,
      });
      expect(Number.isNaN(Date.parse(serviceAccount.createdAt))).toBe(false);

      const [row] = await db.select().from(users).where(eq(users.id, 'service-glean'));
      expect(row).toMatchObject({ displayName: 'Glean', isServiceAccount: true });
    });
  });

  it('answers 409 when the name maps to an existing account id', async () => {
    await withApp(async (app) => {
      await createServiceAccount(app, ADMIN_ID, 'Glean');
      for (const name of ['Glean', 'glean', 'GLEAN!']) {
        const res = await app.request('/api/service-accounts', {
          method: 'POST',
          headers: asUserJson(ADMIN_ID),
          body: JSON.stringify({ name }),
        });
        expect(res.status).toBe(409);
        expect(((await res.json()) as { error: string }).error).toBe('service_account_exists');
      }
      // The first account keeps its name.
      expect((await listAccounts(app)).map((a) => a.name)).toEqual(['Glean']);
    });
  });

  it('rejects invalid names with 400 invalid_name', async () => {
    await withApp(async (app) => {
      const bodies = [
        JSON.stringify({ name: '   ' }),
        JSON.stringify({ name: '日本語' }),
        JSON.stringify({ name: 'x'.repeat(MAX_SERVICE_ACCOUNT_NAME_LENGTH + 1) }),
        JSON.stringify({ name: 7 }),
        JSON.stringify({}),
        'null',
        'not json',
      ];
      for (const body of bodies) {
        const res = await app.request('/api/service-accounts', {
          method: 'POST',
          headers: asUserJson(ADMIN_ID),
          body,
        });
        expect({ body, status: res.status }).toEqual({ body, status: 400 });
        expect(((await res.json()) as { error: string }).error).toBe('invalid_name');
      }
      expect(await listAccounts(app)).toEqual([]);
    });
  });
});

describe('GET /api/service-accounts', () => {
  it('lists only service accounts, sorted by name, each with only its own tokens', async () => {
    await withApp(async (app) => {
      const glean = await createServiceAccount(app, ADMIN_ID, 'Glean');
      const claude = await createServiceAccount(app, ADMIN_ID, 'Claude');
      await mintServiceAccountToken(app, ADMIN_ID, glean.id, ['documents:read'], 'glean-connector');
      await mintServiceAccountToken(app, ADMIN_ID, claude.id, ['comments:write'], 'claude-slack');
      await mintServiceAccountToken(app, ADMIN_ID, claude.id, ['documents:read'], 'claude-tag');
      // A personal token of the admin never shows up here.
      await app.request('/api/tokens', {
        method: 'POST',
        headers: asUserJson(ADMIN_ID),
        body: JSON.stringify({ name: 'personal', scopes: ['read'] }),
      });

      const accounts = await listAccounts(app);
      expect(accounts.map((a) => [a.id, a.name])).toEqual([
        ['service-claude', 'Claude'],
        ['service-glean', 'Glean'],
      ]);
      expect(accounts[0].tokens.map((t) => t.name)).toEqual(['claude-tag', 'claude-slack']);
      expect(accounts[1].tokens.map((t) => t.name)).toEqual(['glean-connector']);
      expect(accounts[1].tokens[0].scopes).toEqual(['documents:read']);
    });
  });
});

describe('POST /api/service-accounts/:accountId/tokens', () => {
  it('mints a token that authenticates as the service account, not the admin', async () => {
    let plaintext = '';
    await withApp(async (app) => {
      const glean = await createServiceAccount(app, ADMIN_ID, 'Glean');
      // D11: every scope is full access, which no single key of a service account holds.
      const refused = await app.request(`/api/service-accounts/${glean.id}/tokens`, {
        method: 'POST',
        headers: asUserJson(ADMIN_ID),
        body: JSON.stringify({ name: 'glean-connector', scopes: API_TOKEN_SCOPES }),
      });
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toBe('invalid_scopes');
      expect(await db.select().from(apiTokens)).toHaveLength(0);

      const res = await app.request(`/api/service-accounts/${glean.id}/tokens`, {
        method: 'POST',
        headers: asUserJson(ADMIN_ID),
        body: JSON.stringify({ name: 'glean-connector', scopes: API_TOKEN_SCOPES.filter((s) => s !== 'documents:delete') }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as CreateTokenResponse;
      expect(body.token.startsWith('primer_pat_')).toBe(true);
      expect(body.summary.expiresAt).toBeNull();
      plaintext = body.token;

      const rows = await db.select().from(apiTokens).where(eq(apiTokens.id, body.summary.id));
      expect(rows.map((r) => r.userId)).toEqual([glean.id]);

      const personal = await app.request('/api/tokens', { headers: asUserJson(ADMIN_ID) });
      expect(((await personal.json()) as ApiTokensListResponse).tokens).toHaveLength(0);
    });

    const { status, me } = await whoami(plaintext);
    expect(status).toBe(200);
    expect(me).toMatchObject({ id: 'service-glean', displayName: 'Glean', isAdmin: false });
  });

  it('attributes each token to its own account', async () => {
    const tokens: Record<string, string> = {};
    await withApp(async (app) => {
      for (const name of ['Claude', 'Glean']) {
        const account = await createServiceAccount(app, ADMIN_ID, name);
        tokens[name] = (await mintServiceAccountToken(app, ADMIN_ID, account.id, ['documents:read'])).token;
      }
    });
    expect((await whoami(tokens.Claude)).me?.id).toBe('service-claude');
    expect((await whoami(tokens.Glean)).me?.id).toBe('service-glean');
  });

  it('requires scopes and a valid token name', async () => {
    await withApp(async (app) => {
      const glean = await createServiceAccount(app, ADMIN_ID, 'Glean');
      const cases: [unknown, string][] = [
        [{ name: 'no-scopes' }, 'scopes_required'],
        [{ name: '   ', scopes: ['documents:read'] }, 'invalid_name'],
        [{ name: 'bad', scopes: ['admin'] }, 'invalid_scopes'],
        [{ name: 'empty', scopes: [] }, 'invalid_scopes'],
      ];
      for (const [body, error] of cases) {
        const res = await app.request(`/api/service-accounts/${glean.id}/tokens`, {
          method: 'POST',
          headers: asUserJson(ADMIN_ID),
          body: JSON.stringify(body),
        });
        expect({ body, status: res.status }).toEqual({ body, status: 400 });
        expect(((await res.json()) as { error: string }).error).toBe(error);
      }
      expect(await db.select().from(apiTokens)).toHaveLength(0);
    });
  });

  it('answers 404 for an unknown account and for a human user id', async () => {
    await withApp(async (app) => {
      for (const accountId of ['service-nope', ADMIN_ID, 'mock-user-1']) {
        const res = await app.request(`/api/service-accounts/${accountId}/tokens`, {
          method: 'POST',
          headers: asUserJson(ADMIN_ID),
          body: JSON.stringify({ name: 'x', scopes: ['documents:read'] }),
        });
        expect({ accountId, status: res.status }).toEqual({ accountId, status: 404 });
      }
      expect(await db.select().from(apiTokens)).toHaveLength(0);
    });
  });
});

describe('a principal flagged by the sign-in claim', () => {
  // It signs in through the identity provider, so its id never starts with the service prefix.
  const CLAIMED_ID = 'idp-sub-claimed';

  async function seedClaimedPrincipalWithKey(): Promise<string> {
    await db
      .insert(users)
      .values({ id: CLAIMED_ID, email: 'claimed@example.com', displayName: 'Claimed', isServiceAccount: true });
    const key = generateToken();
    const id = uuidv7();
    await db.insert(apiTokens).values({
      id,
      userId: CLAIMED_ID,
      name: 'old key',
      tokenHash: key.tokenHash,
      tokenPrefix: key.tokenPrefix,
      scopes: [...API_TOKEN_SCOPES],
    });
    return id;
  }

  it('cannot be minted a key by an admin, which would act as it without its session', async () => {
    await seedClaimedPrincipalWithKey();
    await withApp(async (app) => {
      const res = await app.request(`/api/service-accounts/${CLAIMED_ID}/tokens`, {
        method: 'POST',
        headers: asUserJson(ADMIN_ID),
        body: JSON.stringify({ name: 'minted-by-admin', scopes: ['documents:read'] }),
      });
      expect(res.status).toBe(404);
    });
    expect(await db.select().from(apiTokens).where(eq(apiTokens.name, 'minted-by-admin'))).toHaveLength(0);
  });

  it('is listed as one whose keys an admin cannot mint, unlike an admin-created account', async () => {
    await seedClaimedPrincipalWithKey();
    await withApp(async (app) => {
      await createServiceAccount(app, ADMIN_ID, 'Glean');
      const accounts = await listAccounts(app);
      expect(accounts.map((a) => [a.id, a.canMintKeys])).toEqual([
        [CLAIMED_ID, false],
        ['service-glean', true],
      ]);
    });
  });

  it('is still listed, and an admin can still revoke its key', async () => {
    const keyId = await seedClaimedPrincipalWithKey();
    await withApp(async (app) => {
      const listed = (await listAccounts(app)).find((a) => a.id === CLAIMED_ID);
      expect(listed?.tokens.map((k) => k.id)).toEqual([keyId]);

      const res = await app.request(`/api/service-accounts/${CLAIMED_ID}/tokens/${keyId}`, {
        method: 'DELETE',
        headers: asUserJson(ADMIN_ID),
      });
      expect(res.status).toBe(200);
    });
    const [row] = await db.select().from(apiTokens).where(eq(apiTokens.id, keyId));
    expect(row?.revokedAt).not.toBeNull();
  });
});

describe('a service- row whose flag was cleared by hand', () => {
  it('is refused a key by the admin mint route, so no unflagged row can hold one', async () => {
    await db
      .insert(users)
      .values({ id: 'service-unflagged', email: 'unflagged@example.com', displayName: 'Unflagged', isServiceAccount: false });
    await withApp(async (app) => {
      const res = await app.request('/api/service-accounts/service-unflagged/tokens', {
        method: 'POST',
        headers: asUserJson(ADMIN_ID),
        body: JSON.stringify({ name: 'minted-by-admin', scopes: ['documents:read'] }),
      });
      expect(res.status).toBe(404);
    });
    expect(await db.select().from(apiTokens).where(eq(apiTokens.userId, 'service-unflagged'))).toHaveLength(0);
  });
});

describe('DELETE /api/service-accounts/:accountId/tokens/:tokenId', () => {
  it('revokes a service token; the bearer then gets 401', async () => {
    let plaintext = '';
    await withApp(async (app) => {
      const glean = await createServiceAccount(app, ADMIN_ID, 'Glean');
      const minted = await mintServiceAccountToken(app, ADMIN_ID, glean.id, ['documents:read']);
      plaintext = minted.token;
      expect((await whoami(plaintext)).status).toBe(200);

      const del = await app.request(`/api/service-accounts/${glean.id}/tokens/${minted.summary.id}`, {
        method: 'DELETE',
        headers: asUserJson(ADMIN_ID),
      });
      expect(del.status).toBe(200);

      const [account] = await listAccounts(app);
      expect(account.tokens[0].revokedAt).not.toBeNull();
    });
    expect((await whoami(plaintext)).status).toBe(401);
  });

  it("answers 404 for unknown ids, another account's token, and a personal token", async () => {
    await withApp(async (app) => {
      const glean = await createServiceAccount(app, ADMIN_ID, 'Glean');
      const claude = await createServiceAccount(app, ADMIN_ID, 'Claude');
      const claudeToken = await mintServiceAccountToken(app, ADMIN_ID, claude.id, ['documents:read']);
      const personalRes = await app.request('/api/tokens', {
        method: 'POST',
        headers: asUserJson(ADMIN_ID),
        body: JSON.stringify({ name: 'personal', scopes: ['read'] }),
      });
      const personal = (await personalRes.json()) as CreateTokenResponse;

      const paths = [
        `/api/service-accounts/${glean.id}/tokens/${uuidv7()}`,
        `/api/service-accounts/${glean.id}/tokens/not-a-uuid`,
        `/api/service-accounts/service-nope/tokens/${claudeToken.summary.id}`,
        // Claude's token can't be revoked through Glean.
        `/api/service-accounts/${glean.id}/tokens/${claudeToken.summary.id}`,
        // A person's token can't be revoked through this route at all.
        `/api/service-accounts/${glean.id}/tokens/${personal.summary.id}`,
        `/api/service-accounts/${ADMIN_ID}/tokens/${personal.summary.id}`,
      ];
      for (const path of paths) {
        const res = await app.request(path, { method: 'DELETE', headers: asUserJson(ADMIN_ID) });
        expect({ path, status: res.status }).toEqual({ path, status: 404 });
      }

      const live = await db.select().from(apiTokens);
      expect(live.map((t) => t.revokedAt)).toEqual([null, null]);
    });
  });
});

describe('service account request bodies', () => {
  const INVALID_NAME = { error: 'invalid_name' };

  it('POST /api/service-accounts answers every bad body with invalid_name', async () => {
    await withApp(async (app) => {
      const bodies = [
        'not json',
        '',
        'null',
        '[]',
        '"Glean"',
        '5',
        JSON.stringify({}),
        JSON.stringify({ name: null }),
        JSON.stringify({ name: 7 }),
        JSON.stringify({ name: ' \t ' }),
        JSON.stringify({ name: 'x'.repeat(MAX_SERVICE_ACCOUNT_NAME_LENGTH + 1) }),
        JSON.stringify({ name: '日本語' }),
      ];
      for (const body of bodies) {
        const res = await app.request('/api/service-accounts', { method: 'POST', headers: asUserJson(ADMIN_ID), body });
        expect({ body, status: res.status, json: await res.json() }).toEqual({ body, status: 400, json: INVALID_NAME });
      }
      expect(await listAccounts(app)).toEqual([]);
    });
  });

  it('POST /api/service-accounts trims the name before checking its length', async () => {
    await withApp(async (app) => {
      const name = 'x'.repeat(MAX_SERVICE_ACCOUNT_NAME_LENGTH);
      const res = await app.request('/api/service-accounts', {
        method: 'POST',
        headers: asUserJson(ADMIN_ID),
        body: JSON.stringify({ name: `  ${name}  ` }),
      });
      expect(res.status).toBe(201);
      expect(CreateServiceAccountResponse.parse(await res.json()).serviceAccount.name).toBe(name);
    });
  });

  it('POST /api/service-accounts answers 403 to a non-admin before reading the body', async () => {
    await withApp(async (app) => {
      const res = await app.request('/api/service-accounts', { method: 'POST', headers: asUserJson(NON_ADMIN_ID), body: 'not json' });
      expect({ status: res.status, json: await res.json() }).toEqual({ status: 403, json: { error: 'forbidden' } });
    });
  });

  it('POST tokens answers each refusal with its own body, the name first, then the scopes, then the expiry', async () => {
    await withApp(async (app) => {
      const glean = await createServiceAccount(app, ADMIN_ID, 'Glean');
      const cases: [string, Record<string, string>][] = [
        ['not json', INVALID_NAME],
        ['null', INVALID_NAME],
        ['[]', INVALID_NAME],
        [JSON.stringify({ name: 7, scopes: ['read'] }), INVALID_NAME],
        [JSON.stringify({ name: 'k', expiresAt: 'bad' }), { error: 'scopes_required' }],
        [JSON.stringify({ name: 'k', scopes: 'read' }), { error: 'invalid_scopes' }],
        [JSON.stringify({ name: 'k', scopes: 'full' }), { error: 'invalid_scopes' }],
        [JSON.stringify({ name: 'k', scopes: ['read'], expiresAt: 'bad' }), { error: 'invalid_expiry' }],
        [JSON.stringify({ name: 'k', scopes: ['read'], expiresAt: '2001-01-01T00:00:00Z' }), { error: 'invalid_expiry' }],
      ];
      for (const [body, expected] of cases) {
        const res = await app.request(`/api/service-accounts/${glean.id}/tokens`, {
          method: 'POST',
          headers: asUserJson(ADMIN_ID),
          body,
        });
        expect({ body, status: res.status, json: await res.json() }).toEqual({ body, status: 400, json: expected });
      }
      expect(await db.select().from(apiTokens)).toHaveLength(0);
    });
  });

  it('POST tokens answers 404 for an unknown account before reading the body', async () => {
    await withApp(async (app) => {
      const res = await app.request('/api/service-accounts/service-nobody/tokens', {
        method: 'POST',
        headers: asUserJson(ADMIN_ID),
        body: 'not json',
      });
      expect({ status: res.status, json: await res.json() }).toEqual({ status: 404, json: { error: 'not_found' } });
    });
  });

  it('POST tokens gives a key no expiry unless one is asked for, and keeps the one asked for', async () => {
    await withApp(async (app) => {
      const glean = await createServiceAccount(app, ADMIN_ID, 'Glean');
      const post = (body: unknown) =>
        app.request(`/api/service-accounts/${glean.id}/tokens`, {
          method: 'POST',
          headers: asUserJson(ADMIN_ID),
          body: JSON.stringify(body),
        });
      const undated = await post({ name: '  undated  ', scopes: ['read'] });
      expect(undated.status).toBe(201);
      const undatedSummary = CreateTokenResponse.parse(await undated.json()).summary;
      expect(undatedSummary).toMatchObject({ name: 'undated', expiresAt: null, scopes: ['documents:read', 'users:read'] });

      const chosen = new Date(Date.now() + 7 * 86_400_000).toISOString();
      const dated = await post({ name: 'dated', scopes: ['documents:read'], expiresAt: chosen });
      expect(dated.status).toBe(201);
      expect(CreateTokenResponse.parse(await dated.json()).summary.expiresAt).toBe(chosen);
    });
  });
});
