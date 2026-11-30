import type { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import type { LivePageInfo } from '@polygonlabs/primer-api-types';
import type { AppDeps, AppVariables } from '../app.ts';
import { tokenScopes } from '../auth/scopes.ts';
import { db } from '../db/client.ts';
import { documents } from '../db/schema.ts';
import { liveAccess } from '../live/access.ts';
import { firstVersionId, loadPageSource } from '../page/service.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A live HTML page's base, for the browser's page view: the version whose
 * content route serves the page (sandboxed, with its CSP), version 1 (where
 * its threads live) and each pid's stamped text. People's current text comes over the live socket, never here.
 */
export function registerPageRoutes(app: Hono<{ Variables: AppVariables }>, deps: AppDeps): void {
  app.get('/api/documents/:docId/page', async (c) => {
    const documentId = c.req.param('docId');
    if (!UUID_RE.test(documentId)) return c.json({ error: 'not_found' }, 404);
    if ((await liveAccess(c.get('user'), c.get('authMethod'), tokenScopes(c), documentId)) === 'none') {
      return c.json({ error: 'not_found' }, 404);
    }
    const [doc] = await db.select({ mode: documents.mode, format: documents.format }).from(documents).where(eq(documents.id, documentId));
    if (doc?.mode !== 'live' || doc.format !== 'html') return c.json({ error: 'not_a_page' }, 400);
    const [source, threadVersionId] = await Promise.all([loadPageSource(deps.storage, documentId), firstVersionId(documentId)]);
    if (!source || !threadVersionId) return c.json({ error: 'not_found' }, 404);
    const body: LivePageInfo = {
      documentId,
      versionId: source.versionId,
      versionNumber: source.versionNumber,
      threadVersionId,
      texts: Object.fromEntries(source.pids.map((p) => [p.pid, p.text])),
    };
    return c.json(body, 200);
  });
}
