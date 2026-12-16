import { createHash, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import type { AppVariables } from '../app.ts';
import { db } from '../db/client.ts';
import { setPrincipalActive } from '../auth/deprovision.ts';

// SCIM 2.0 (RFC 7643/7644), only as far as deprovisioning needs: the identity
// provider finds or creates a person, then sets `active`. `active=false` (or
// DELETE) ends all their access (auth/deprovision.ts). Enabled by SCIM_TOKEN;
// without it every /scim path is 404. Setup: docs/operations/scim.md.

/** Ids of people the identity provider created before their first sign-in.
 *  Their first sign-in adopts the row by email (routes/auth.ts). */
export const SCIM_ID_PREFIX = 'scim:';

const USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';
const MAX_COUNT = 100;

type Row = { id: string; email: string; display_name: string; disabled_at: Date | string | null; created_at: Date | string };
type Status = 200 | 201 | 400 | 401 | 404;

const iso = (v: Date | string) => (v instanceof Date ? v : new Date(v)).toISOString();

function scim(c: Context, body: unknown, status: Status = 200): Response {
  return c.body(JSON.stringify(body), status, { 'content-type': 'application/scim+json; charset=utf-8' });
}

function scimError(c: Context, status: Exclude<Status, 200 | 201>, detail: string, scimType?: string): Response {
  return scim(c, { schemas: [ERROR_SCHEMA], status: String(status), detail, ...(scimType ? { scimType } : {}) }, status);
}

function resource(r: Row) {
  return {
    schemas: [USER_SCHEMA],
    id: r.id,
    userName: r.email,
    displayName: r.display_name,
    name: { formatted: r.display_name },
    emails: [{ value: r.email, primary: true, type: 'work' }],
    active: r.disabled_at === null,
    meta: { resourceType: 'User', created: iso(r.created_at) },
  };
}

const SELECT_USER = sql`SELECT id, email, display_name, disabled_at, created_at FROM users`;

async function byId(id: string): Promise<Row | undefined> {
  const rows = (await db.execute(sql`${SELECT_USER} WHERE id = ${id}`)) as unknown as Row[];
  return rows[0];
}

/** The oldest principal with this email, case-insensitive. */
async function byEmail(email: string): Promise<Row | undefined> {
  const rows = (await db.execute(sql`
    ${SELECT_USER} WHERE lower(email) = lower(${email}) ORDER BY created_at, id LIMIT 1
  `)) as unknown as Row[];
  return rows[0];
}

/** `true`/`false`, also as the strings some providers send; else undefined. */
function asActive(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string' && /^(true|false)$/i.test(v)) return v.toLowerCase() === 'true';
  return undefined;
}

/** An object's `active`; SCIM attribute names are case-insensitive. */
function activeOf(obj: unknown): boolean | undefined {
  if (!obj || typeof obj !== 'object') return undefined;
  const key = Object.keys(obj).find((k) => k.toLowerCase() === 'active');
  return key === undefined ? undefined : asActive((obj as Record<string, unknown>)[key]);
}

/** The `active` a PATCH sets, if any (`path: "active"`, schema-qualified or
 *  not, or a value object). */
function patchedActive(body: unknown): boolean | undefined {
  const ops = (body as { Operations?: unknown })?.Operations;
  if (!Array.isArray(ops)) return undefined;
  let active: boolean | undefined;
  for (const op of ops as { op?: unknown; path?: unknown; value?: unknown }[]) {
    if (typeof op?.op !== 'string' || !/^(replace|add)$/i.test(op.op)) continue;
    if (typeof op.path === 'string') {
      if (op.path.toLowerCase().replace(`${USER_SCHEMA.toLowerCase()}:`, '') === 'active') active = asActive(op.value) ?? active;
    } else {
      active = activeOf(op.value) ?? active;
    }
  }
  return active;
}

function tokenMatches(header: string | undefined, token: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();
  return timingSafeEqual(digest(header.slice('Bearer '.length).trim()), digest(token));
}

async function readJson(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await c.req.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Applies `active` (when given) and answers with the person as they now are. */
async function respondAfter(c: Context, row: Row, active: boolean | undefined, status: 200 | 201): Promise<Response> {
  // Always applied: a repeat deactivation also catches a same-email row
  // still active; activating someone already active changes nothing.
  if (active !== undefined) await setPrincipalActive(row.id, active);
  const now = await byId(row.id);
  return now ? scim(c, resource(now), status) : scimError(c, 404, 'User not found');
}

export function registerScimRoutes(app: Hono<{ Variables: AppVariables }>, opts: { token?: string }): void {
  app.use('/scim/*', async (c, next) => {
    if (!opts.token) return c.notFound();
    if (!tokenMatches(c.req.header('authorization'), opts.token)) return scimError(c, 401, 'Invalid bearer token');
    return next();
  });

  app.get('/scim/v2/ServiceProviderConfig', (c) =>
    scim(c, {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: MAX_COUNT },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        { type: 'oauthbearertoken', name: 'Bearer token', description: 'The SCIM_TOKEN configured on the server.' },
      ],
    }),
  );

  app.get('/scim/v2/Users', async (c) => {
    const startIndex = Math.max(1, Number.parseInt(c.req.query('startIndex') ?? '1', 10) || 1);
    const count = Math.min(MAX_COUNT, Math.max(0, Number.parseInt(c.req.query('count') ?? String(MAX_COUNT), 10) || 0));
    const filter = c.req.query('filter');
    let rows: Row[];
    let total: number;
    if (filter !== undefined) {
      const m = /^\s*userName\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter);
      if (!m) return scimError(c, 400, 'Only filter=userName eq "..." is supported', 'invalidFilter');
      const found = await byEmail(m[1]!.replace(/\\(.)/g, '$1'));
      total = found ? 1 : 0;
      rows = found && startIndex === 1 && count > 0 ? [found] : [];
    } else {
      const [{ n }] = (await db.execute(sql`SELECT count(*)::int AS n FROM users`)) as unknown as { n: number }[];
      total = n;
      rows = (await db.execute(sql`
        ${SELECT_USER} ORDER BY created_at, id OFFSET ${startIndex - 1} LIMIT ${count}
      `)) as unknown as Row[];
    }
    return scim(c, {
      schemas: [LIST_SCHEMA],
      totalResults: total,
      startIndex,
      itemsPerPage: rows.length,
      Resources: rows.map(resource),
    });
  });

  app.get('/scim/v2/Users/:id', async (c) => {
    const row = await byId(c.req.param('id'));
    return row ? scim(c, resource(row)) : scimError(c, 404, 'User not found');
  });

  // Primer creates people at their first sign-in, so a create links to the
  // person with this email when there is one. Otherwise it adds a principal
  // with a provisional id that their first sign-in adopts.
  app.post('/scim/v2/Users', async (c) => {
    const body = await readJson(c);
    // userName is the person's email, the one they sign in with: lookups
    // (filter userName eq) and sign-in both match on it.
    const email = typeof body?.userName === 'string' ? body.userName.trim() : '';
    if (!body || !/^[^\s@]+@[^\s@]+$/.test(email)) {
      return scimError(c, 400, "userName must be the person's email", 'invalidValue');
    }
    const active = activeOf(body);

    const existing = await byEmail(email);
    if (existing) return respondAfter(c, existing, active, 201);

    const name = body.name as { formatted?: unknown; givenName?: unknown; familyName?: unknown } | undefined;
    const given = [name?.givenName, name?.familyName].filter((s): s is string => typeof s === 'string' && s.trim() !== '').join(' ');
    const displayName =
      [body.displayName, name?.formatted, given].find((s): s is string => typeof s === 'string' && s.trim() !== '')?.trim() ?? email;
    const id = `${SCIM_ID_PREFIX}${uuidv7()}`;
    await db.execute(sql`INSERT INTO users (id, email, display_name) VALUES (${id}, ${email}, ${displayName})`);
    return respondAfter(c, (await byId(id))!, active, 201);
  });

  // A full replace: Primer keeps the name and email it gets at sign-in and
  // takes only `active`.
  app.put('/scim/v2/Users/:id', async (c) => {
    const row = await byId(c.req.param('id'));
    if (!row) return scimError(c, 404, 'User not found');
    const body = await readJson(c);
    if (!body) return scimError(c, 400, 'A JSON object is required', 'invalidSyntax');
    return respondAfter(c, row, activeOf(body), 200);
  });

  app.patch('/scim/v2/Users/:id', async (c) => {
    const row = await byId(c.req.param('id'));
    if (!row) return scimError(c, 404, 'User not found');
    const body = await readJson(c);
    if (!body) return scimError(c, 400, 'A PatchOp body is required', 'invalidSyntax');
    return respondAfter(c, row, patchedActive(body), 200);
  });

  app.delete('/scim/v2/Users/:id', async (c) => {
    if (!(await setPrincipalActive(c.req.param('id'), false))) return scimError(c, 404, 'User not found');
    return c.body(null, 204);
  });
}
