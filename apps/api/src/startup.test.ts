import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

describe('startup', () => {
  it('refuses AUTH_MODE=proxy with a pointer to OIDC', () => {
    const run = spawnSync(process.execPath, ['--import', 'tsx', resolve(import.meta.dirname, 'index.ts')], {
      env: { ...process.env, AUTH_MODE: 'proxy', PORT: '0' },
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('AUTH_MODE=proxy was removed; sign-in is OIDC');
  }, 60_000);
});
