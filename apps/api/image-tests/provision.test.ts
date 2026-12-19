import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Runs `provision` inside the built release image, the way an operator or a
// bundled install does: ensure, list, revoke, and the refusals.
const run = Math.random().toString(36).slice(2, 8);
const network = `primer-image-test-${run}`;
const dbHost = `primer-image-test-db-${run}`;
const repoRoot = resolve(import.meta.dirname, '../../..');
const specDir = mkdtempSync(join(tmpdir(), 'primer-provision-spec-'));
// The image runs as its own user, not the runner's: it must be able to read the spec.
chmodSync(specDir, 0o755);
let image = process.env.PRIMER_TEST_IMAGE ?? '';
const ISSUER = 'https://idp.example.test';

const docker = (args: string[]) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** Runs the image's provision entry point; returns parsed stdout, or the error JSON on a non-zero exit. */
function provision(...args: string[]): { ok: boolean; out: any } {
  try {
    const out = docker([
      'run', '--rm', '--network', network, '-v', `${specDir}:/spec:ro`,
      '-e', `DATABASE_URL=postgres://primer:primer@${dbHost}:5432/primer_test`,
      '-e', `OKTA_ISSUER=${ISSUER}`,
      image, 'node', 'dist/jobs/provision-cli.js', ...args,
    ]);
    return { ok: true, out: JSON.parse(out) };
  } catch (err) {
    return { ok: false, out: JSON.parse(String((err as { stderr?: string }).stderr).trim().split('\n').pop()!) };
  }
}

function ensure(spec: unknown) {
  writeFileSync(join(specDir, 'spec.json'), JSON.stringify(spec), { mode: 0o644 });
  return provision('ensure', '--spec', '/spec/spec.json');
}

const secret = randomBytes(24).toString('hex');
const key = (scopes: unknown) => ({
  sha256: createHash('sha256').update(secret).digest('hex'),
  prefix: secret.slice(0, 8),
  label: 'Image test',
  scopes,
});
const person = { issuer: ISSUER, subject: 'image-sub-1', email: 'image@polygon.technology', name: 'Image' };

beforeAll(() => {
  if (!image) {
    image = `primer-image-test:${run}`;
    docker(['build', '-f', join(repoRoot, 'apps/api/Dockerfile'), '-t', image, repoRoot]);
  }
  docker(['network', 'create', network]);
  docker([
    'run', '-d', '--name', dbHost, '--network', network,
    '-e', 'POSTGRES_USER=primer', '-e', 'POSTGRES_PASSWORD=primer', '-e', 'POSTGRES_DB=primer_test',
    'postgres:17.9',
  ]);
  for (let i = 0; ; i++) {
    try {
      // Over TCP: the server the image runs while it initialises listens only on its socket.
      docker(['exec', dbHost, 'pg_isready', '-h', '127.0.0.1', '-U', 'primer', '-d', 'primer_test']);
      break;
    } catch (err) {
      if (i > 30) throw err;
      execFileSync('sleep', ['1']);
    }
  }
  docker([
    'run', '--rm', '--network', network,
    '-e', `DATABASE_URL=postgres://primer:primer@${dbHost}:5432/primer_test`,
    image, 'node', 'dist/db/migrate.js',
  ]);
});

afterAll(() => {
  for (const args of [['rm', '-f', '-v', dbHost], ['network', 'rm', network]]) {
    try { docker(args); } catch { /* already gone */ }
  }
  if (!process.env.PRIMER_TEST_IMAGE && image) {
    try { docker(['rmi', image]); } catch { /* in use or gone */ }
  }
  rmSync(specDir, { recursive: true, force: true });
});

describe('provision in the release image', () => {
  it('ensures a principal and key, repeats safely, lists and revokes', () => {
    const first = ensure({ principal: person, key: key(['read', 'write']) });
    expect(first.ok).toBe(true);
    expect(first.out).toMatchObject({ principalId: 'image-sub-1', changed: true });

    expect(ensure({ principal: person, key: key(['read', 'write']) }).out).toMatchObject({ keyId: first.out.keyId, changed: false });

    const listed = provision('list', '--principal', 'image-sub-1');
    expect(listed.out).toHaveLength(1);
    expect(listed.out[0]).toMatchObject({ id: first.out.keyId, label: 'Image test', prefix: secret.slice(0, 8), expiresAt: null, revokedAt: null });
    expect(listed.out[0].scopes.length).toBeGreaterThan(0);

    expect(provision('revoke', '--key', first.out.keyId).out).toEqual({ keyId: first.out.keyId, changed: true });
    expect(provision('list', '--principal', 'image-sub-1').out[0].revokedAt).not.toBeNull();
  });

  it('refuses an account it did not create, a changed email, and full access for a service account', () => {
    const seeded = { issuer: ISSUER, subject: 'service-claude', email: 'claude-service@polygon.technology', name: 'Claude', serviceAccount: true };
    const existing = ensure({ principal: seeded, key: key(['read']) });
    expect(existing.ok).toBe(false);
    // The seeded row's id is in the service-account id space, which provision refuses before it looks at the row.
    expect(existing.out.error).toMatch(/existing account|service-account id space/);

    const other = ensure({ principal: { ...person, email: 'other@polygon.technology' }, key: key(['read']) });
    expect(other.ok).toBe(false);
    expect(other.out.error).toMatch(/another email or name/);

    const full = ensure({
      principal: { issuer: ISSUER, subject: 'image-bot', email: 'bot@polygon.technology', name: 'Bot', serviceAccount: true },
      key: key('full'),
    });
    expect(full.ok).toBe(false);
    expect(full.out.error).toMatch(/full access/);
  });
});
