import type { Hono } from 'hono';

import { eq } from 'drizzle-orm';

import type {
  MentionableUsersResponse,
  UserLookupResponse,
  UserSearchResponse,
} from '@polygonlabs/primer-api-types';

import { UserLookupEmail } from '@polygonlabs/primer-api-types';

import type { AppDeps, AppVariables } from '../app.ts';

import { db } from '../db/client.ts';
import { documents, documentCollaborators } from '../db/schema.ts';
import { validate } from '../lib/validate.ts';

const TYPEAHEAD_LIMIT = 20;

export function registerUserRoutes(app: Hono<{ Variables: AppVariables }>, deps: AppDeps): void {
  app.get('/api/users/mentionable', async (c) => {
    const me = c.get('user');
    // Service accounts (Claude, Glean, …) can't be mentioned — they only act via API tokens.
    const rows = await deps.db.users.listMentionable({ excludeUserId: me.id });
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
    const parsed = await validate(c, {
      schema: UserLookupEmail,
      value: c.req.query('email'),
      refusal: { status: 400, body: { error: 'bad_request', message: 'email query param is required' } },
    });
    if (!parsed.ok) return parsed.response;
    const email = parsed.data;
    const id = await deps.db.users.findIdByEmail({ email });
    if (id === null) return c.json({ error: 'not_found' }, 404);
    const body: UserLookupResponse = { id };
    return c.json(body, 200);
  });

  app.get('/api/users', async (c) => {
    const q = (c.req.query('q') ?? '').trim();
    if (q.length === 0) {
      const empty: UserSearchResponse = { users: [] };
      return c.json(empty, 200);
    }

    const docId = c.req.query('docId') ?? null;

    // Excluded: service accounts, plus the caller, (optionally) the owner and
    // existing collaborators.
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

    const rows = await deps.db.users.searchByDisplayNamePrefix({
      prefix: q,
      excludeIds: Array.from(excluded),
      limit: TYPEAHEAD_LIMIT,
    });

    const body: UserSearchResponse = { users: rows };
    return c.json(body, 200);
  });
}
