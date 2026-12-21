import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { eq } from 'drizzle-orm';
import { describe, it, expect } from 'vitest';

import type { ServiceAccountClaimSetting } from '../auth/serviceAccountClaim.ts';

import { createApp } from '../app.ts';
import { makeMockOktaAdapter } from '../auth/okta.ts';
import { mockResolver } from '../auth/resolver.ts';
import { db } from '../db/client.ts';
import { sessions, users } from '../db/schema.ts';
import { NoopNotifier } from '../notifications/notifier.ts';
import { FilesystemStorage } from '../storage/filesystem.ts';
import { testAppDeps } from '../test/appDeps.ts';

const SETTING: ServiceAccountClaimSetting = { claim: 'groups', value: 'primer-service-accounts' };
const SUB = 'okta-sub-svc';

// Signs in through the real /auth/login and /auth/callback routes and the real database.
// Only the identity provider is stood in for, and it carries the raw claim.
async function signIn(input: {
  setting: ServiceAccountClaimSetting | undefined;
  rawClaim: unknown;
  sub?: string;
  expectedStatus?: number;
}): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'primer-auth-claim-'));
  try {
    const app = createApp(testAppDeps({
      storage: new FilesystemStorage(root),
      notifier: new NoopNotifier(),
      userResolver: mockResolver,
      oktaAdapter: makeMockOktaAdapter({
        claims: {
          sub: input.sub ?? SUB,
          email: 'svc@polygon.technology',
          name: 'Svc',
          ...(input.rawClaim === undefined ? {} : { serviceAccountClaim: input.rawClaim }),
        },
      }),
      authCookieName: 'primer_sid',
      authStateCookieName: 'primer_auth_state',
      ...(input.setting ? { serviceAccountClaim: input.setting } : {}),
    }));
    const login = await app.request('/auth/login', { redirect: 'manual' });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const res = await app.request('/auth/callback?code=fake-code&state=mock-state', {
      redirect: 'manual',
      headers: { cookie },
    });
    expect(res.status).to.equal(input.expectedStatus ?? 302);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function flag(): Promise<boolean | undefined> {
  const [row] = await db.select().from(users).where(eq(users.id, SUB));
  return row?.isServiceAccount;
}

describe('/auth/callback service-account id space', () => {
  it('refuses a subject that starts with the service-account prefix: no session, row untouched', async () => {
    const ID = 'service-glean';
    await db.insert(users).values({
      id: ID,
      email: 'service-glean@service-accounts.invalid',
      displayName: 'Glean',
      isServiceAccount: true,
    });
    await signIn({ setting: SETTING, rawClaim: undefined, sub: ID, expectedStatus: 403 });
    expect(await db.select().from(sessions).where(eq(sessions.userId, ID))).to.have.lengthOf(0);
    const [row] = await db.select().from(users).where(eq(users.id, ID));
    expect(row).to.have.property('email', 'service-glean@service-accounts.invalid');
  });
});

describe('/auth/callback service-account claim', () => {
  it('flags a new user whose sign-in carries the configured claim', async () => {
    await signIn({ setting: SETTING, rawClaim: ['staff', 'primer-service-accounts'] });
    expect(await flag()).to.equal(true);
  });

  it('flags an existing unflagged user who signs in with the claim', async () => {
    await db.insert(users).values({ id: SUB, email: 'svc@polygon.technology', displayName: 'Old name' });
    expect(await flag()).to.equal(false);
    await signIn({ setting: SETTING, rawClaim: 'primer-service-accounts' });
    expect(await flag()).to.equal(true);
    const [row] = await db.select().from(users).where(eq(users.id, SUB));
    expect(row).to.have.property('displayName', 'Svc');
  });

  it('keeps the flag on a later sign-in without the claim', async () => {
    await signIn({ setting: SETTING, rawClaim: ['primer-service-accounts'] });
    await signIn({ setting: SETTING, rawClaim: ['staff'] });
    expect(await flag()).to.equal(true);
    await signIn({ setting: SETTING, rawClaim: undefined });
    expect(await flag()).to.equal(true);
  });

  it('keeps the flag on a sign-in after the setting is removed', async () => {
    await signIn({ setting: SETTING, rawClaim: ['primer-service-accounts'] });
    await signIn({ setting: undefined, rawClaim: ['primer-service-accounts'] });
    expect(await flag()).to.equal(true);
  });

  it('flags nobody when no claim is configured, even if the token carries one', async () => {
    await signIn({ setting: undefined, rawClaim: ['primer-service-accounts'] });
    expect(await flag()).to.equal(false);
  });

  it('does not flag on a claim that only resembles the configured value', async () => {
    await signIn({ setting: SETTING, rawClaim: ['Primer-Service-Accounts'] });
    expect(await flag()).to.equal(false);
  });
});
