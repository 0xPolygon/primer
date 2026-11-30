import type { Hono } from 'hono';
import { and, eq, ilike, inArray, ne, notInArray, sql } from 'drizzle-orm';
import type { AppVariables } from '../app.ts';
import { documents, documentCollaborators, users } from '../db/schema.ts';
import { db } from '../db/client.ts';
import { actorName } from '../lib/actors.ts';
import type {
  MentionableUsersResponse,
  UserLookupResponse,
  UserSearchResponse,
} from '@polygonlabs/primer-api-types';

const TYPEAHEAD_LIMIT = 20;
const MAX_NAME_IDS = 100;

export function registerUserRoutes(app: Hono<{ Variables: AppVariables }>): void {
  app.get('/api/users/mentionable', async (c) => {
    const me = c.get('user');
    const rows = await db
      .select({ id: users.id, displayName: users.displayName, email: users.email })
      .from(users)
      // Agents can't be mentioned — they act only through tokens.
      .where(and(ne(users.id, me.id), eq(users.kind, 'person')));
    const body: MentionableUsersResponse = { users: rows };
    return c.json(body, 200);
  });

  // User-lookup primitive (issue #78): resolve a human-entered email to the
  // canonical server user id. Consumers name their responsible humans and
  // classify authority by comparing those identities against the
  // server-attributed row author on document events — that only works when
  // both sides live in the same id space, so tooling resolves up front and
  // refuses on an unresolvable entry rather than silently misclassifying.
  // Case-insensitive on the email; 404 when no user matches.
  app.get('/api/users/lookup', async (c) => {
    const email = (c.req.query('email') ?? '').trim();
    if (email.length === 0) {
      return c.json({ error: 'bad_request', message: 'email query param is required' }, 400);
    }
    const [row] = await db
      .select({ id: users.id, email: users.email, displayName: users.displayName })
      .from(users)
      .where(sql`lower(${users.email}) = ${email.toLowerCase()}`)
      .limit(1);
    if (!row) return c.json({ error: 'not_found' }, 404);
    const body: UserLookupResponse = row;
    return c.json(body, 200);
  });

  // Display names for user ids, as Primer names actors everywhere (an agent
  // as "<name> (via <person>)"): the live editor names comment and
  // suggestion authors with them. Unknown ids are left out.
  app.get('/api/users/names', async (c) => {
    const ids = [...new Set((c.req.query('ids') ?? '').split(',').filter((id) => id.length > 0 && id.length <= 200))].slice(0, MAX_NAME_IDS);
    if (ids.length === 0) return c.json({ names: {} }, 200);
    const rows = await db.select({ id: users.id, name: actorName }).from(users).where(inArray(users.id, ids));
    return c.json({ names: Object.fromEntries(rows.map((r) => [r.id, r.name])) }, 200);
  });

  app.get('/api/users', async (c) => {
    const q = (c.req.query('q') ?? '').trim();
    if (q.length === 0) {
      const empty: UserSearchResponse = { users: [] };
      return c.json(empty, 200);
    }

    const docId = c.req.query('docId') ?? null;

    // Excluded ids: caller + (optionally) owner + existing collaborators.
    // Agents are never offered (people only, below).
    const excluded = new Set<string>([c.get('user').id]);
    if (docId) {
      const [doc] = await db
        .select({ uploaderId: documents.uploaderId })
        .from(documents)
        .where(eq(documents.id, docId));
      if (doc) {
        excluded.add(doc.uploaderId);
        const collabRows = await db
          .select({ userId: documentCollaborators.userId })
          .from(documentCollaborators)
          .where(eq(documentCollaborators.documentId, docId));
        for (const r of collabRows) excluded.add(r.userId);
      }
    }

    const rows = await db
      .select({ id: users.id, displayName: users.displayName, email: users.email })
      .from(users)
      .where(
        and(
          ilike(users.displayName, `${q}%`),
          eq(users.kind, 'person'),
          notInArray(users.id, Array.from(excluded)),
        ),
      )
      .orderBy(sql`lower(${users.displayName})`)
      .limit(TYPEAHEAD_LIMIT);

    const body: UserSearchResponse = { users: rows };
    return c.json(body, 200);
  });
}
