import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { z } from 'zod';

/**
 * One login as stored on disk. Entries written before OAuth have no `kind`
 * and are PATs. Unknown keys are kept, because a save or refresh rewrites the
 * entry it read. An entry that does not match reads as no login.
 */
export const TokenStoreEntry = z.looseObject({
  /** PAT id; absent for OAuth entries. */
  tokenId: z.string().optional(),
  token: z.string(),
  prefix: z.string(),
  savedAt: z.string(),
  kind: z.enum(['pat', 'oauth']).optional(),
  refreshToken: z.string().optional(),
  /** A refresh token sent without an answer: never refreshed with again (the
   *  server may have rotated it), but still revocable, which ends its login. */
  spentRefreshToken: z.string().optional(),
  accessExpiresAt: z.string().optional(),
  clientId: z.string().optional(),
});

export type TokenStoreEntry = z.infer<typeof TokenStoreEntry>;

// The file is checked only as an object of entries, never entry by entry, so
// one malformed entry cannot make a save, clear or refresh drop the others.
const TokenStoreFile = z.record(z.string(), z.unknown());

export type TokenStoreFile = z.infer<typeof TokenStoreFile>;

/**
 * Returns the default token store path: `$PRIMER_TOKEN_FILE` if set,
 * else `~/.config/primer/tokens.json`.
 */
export function defaultStorePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PRIMER_TOKEN_FILE;
  if (override && override.length > 0) return override;
  return path.join(os.homedir(), '.config', 'primer', 'tokens.json');
}

/**
 * Normalizes a Primer API base URL for use as a token store key.
 * - Lowercases the host (preserving pathname case).
 * - Strips a trailing slash from the pathname.
 * - Throws on invalid URLs.
 */
export function normalizeBaseUrl(s: string): string {
  // `new URL` throws TypeError on invalid input.
  const url = new URL(s);
  const pathname = url.pathname.replace(/\/$/, '');
  return `${url.protocol}//${url.host.toLowerCase()}${pathname}`;
}

async function readStoreFile(filePath: string): Promise<TokenStoreFile> {
  try {
    const raw = await fsp.readFile(filePath, 'utf-8');
    const parsed = TokenStoreFile.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    // Missing file, malformed JSON, or unreadable — caller treats as empty.
    return {};
  }
}

async function writeStoreFile(filePath: string, data: object): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp`;
  try {
    const fh = await fsp.open(tmpPath, 'w', 0o600);
    try {
      await fh.writeFile(JSON.stringify(data, null, 2));
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fsp.rename(tmpPath, filePath);
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Persists a token entry under `normalizeBaseUrl(baseUrl)`.
 * Atomic via temp file + rename. File mode 0600, dir mode 0700.
 */
export async function saveToken(
  opts: {
    baseUrl: string;
    tokenId?: string;
    token: string;
    prefix: string;
    kind?: 'pat' | 'oauth';
    refreshToken?: string;
    accessExpiresAt?: string;
    clientId?: string;
  },
  options?: { path?: string },
): Promise<void> {
  const filePath = options?.path ?? defaultStorePath();
  const key = normalizeBaseUrl(opts.baseUrl);

  const { baseUrl: _baseUrl, ...rest } = opts;
  const current = await readStoreFile(filePath);
  current[key] = { ...rest, kind: opts.kind ?? 'pat', savedAt: new Date().toISOString() };

  await writeStoreFile(filePath, current);
}

/**
 * Returns the entry for `baseUrl` (looked up by normalized key), or null
 * if the file is missing, malformed, or has no matching entry. Never logs.
 */
export async function loadToken(
  baseUrl: string,
  options?: { path?: string },
): Promise<TokenStoreEntry | null> {
  const filePath = options?.path ?? defaultStorePath();
  let key: string;
  try {
    key = normalizeBaseUrl(baseUrl);
  } catch {
    return null;
  }
  const file = await readStoreFile(filePath);
  const entry = TokenStoreEntry.safeParse(file[key]);
  return entry.success ? entry.data : null;
}

/**
 * Removes the entry for `baseUrl` (if present) and rewrites the file.
 * If the file is absent, this is a no-op. The file is preserved (possibly
 * with `{}`) rather than unlinked — the file structure is the invariant.
 */
export async function clearToken(
  baseUrl: string,
  options?: { path?: string },
): Promise<void> {
  const filePath = options?.path ?? defaultStorePath();
  const key = normalizeBaseUrl(baseUrl);

  // If the file doesn't exist at all, there's nothing to clear.
  try {
    await fsp.stat(filePath);
  } catch {
    return;
  }

  const current = await readStoreFile(filePath);
  if (!(key in current)) return;
  delete current[key];

  await writeStoreFile(filePath, current);
}

/**
 * Resolves the active API token for `baseUrl`.
 * Precedence: `PRIMER_API_TOKEN` env > stored entry > undefined.
 * The env override never reads the store.
 */
export async function resolveToken(opts: {
  env: NodeJS.ProcessEnv;
  baseUrl: string;
  path?: string;
}): Promise<string | undefined> {
  const envToken = opts.env.PRIMER_API_TOKEN;
  if (envToken && envToken.length > 0) return envToken;
  const entry = await loadToken(opts.baseUrl, { path: opts.path });
  return entry?.token;
}

// ───────────────────────────── Refresh lock ─────────────────────────────

/** A refresh gives up after this long, so a live holder never keeps the lock
 *  longer. */
export const REFRESH_TIMEOUT_MS = 30_000;
/** Only a holder that died mid-refresh leaves a lock this old: a live one
 *  finishes or times out well before. Breaking a live holder's lock would let
 *  a second process replay the refresh token it is spending. */
const LOCK_STALE_MS = 2 * REFRESH_TIMEOUT_MS;
const LOCK_RETRY_MS = 50;

async function withLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      await (await fsp.open(lockPath, 'wx', 0o600)).close();
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const st = await fsp.stat(lockPath).catch(() => null);
      if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        await fsp.unlink(lockPath).catch(() => {});
      } else {
        await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
      }
    }
  }
  try {
    return await fn();
  } finally {
    await fsp.unlink(lockPath).catch(() => {});
  }
}

/**
 * Refreshes the entry under `<store>.lock`, held for the whole refresh. The
 * entry is re-read once the lock is held, so a caller that waited (in this
 * process or another sharing the file) sees the winner's tokens and `stale`
 * returns false: one refresh serves every concurrent caller. A refresh token
 * rotates on use, so two racing refreshes would revoke the grant. `refresh`
 * must finish within REFRESH_TIMEOUT_MS.
 */
export async function refreshStoredToken(
  baseUrl: string,
  stale: (entry: TokenStoreEntry) => boolean,
  refresh: (entry: TokenStoreEntry) => Promise<Partial<TokenStoreEntry>>,
  options?: { path?: string },
): Promise<TokenStoreEntry | null> {
  const filePath = options?.path ?? defaultStorePath();
  return withLock(`${filePath}.lock`, async () => {
    const current = await loadToken(baseUrl, options);
    if (!current || !stale(current)) return current;
    const next = { ...current, ...(await refresh(current)), savedAt: new Date().toISOString() };
    const file = await readStoreFile(filePath);
    file[normalizeBaseUrl(baseUrl)] = next;
    await writeStoreFile(filePath, file);
    return next;
  });
}
