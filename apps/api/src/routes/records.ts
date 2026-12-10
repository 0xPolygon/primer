import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppVariables } from '../app.ts';
import { MAX_RECORDS_BATCH, MAX_RECORD_BYTES, readRecords, writeRecords } from '../records/store.ts';
import { attributionFor } from '../live/service.ts';
import { widgetImage } from '../widgets/store.ts';

type Ctx = Context<{ Variables: AppVariables }>;

const STATUS = { not_found: 404, forbidden: 403, bad_request: 400, rate_limited: 429, widget_invalid: 422, conflict: 409 } as const;

function refused(c: Ctx, failure: { code: keyof typeof STATUS; message: string; fix?: string }) {
  return c.json({ error: failure.code, message: failure.message, fix: failure.fix }, STATUS[failure.code]);
}

/**
 * A live document's shared records and widget images, for the web editor.
 * Agents use the same services through the MCP tools (mcp/widgetTools.ts).
 * Collection names (which may contain `/`) travel in the query and body.
 */
export function registerRecordRoutes(app: Hono<{ Variables: AppVariables }>): void {
  app.get('/api/documents/:docId/records', async (c) => {
    const limit = Number(c.req.query('limit'));
    const out = await readRecords(c.req.param('docId'), c.get('user'), {
      collection: c.req.query('collection'),
      limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
      after: c.req.query('after'),
    });
    return out.ok ? c.json(out.value) : refused(c, out);
  });

  app.post(
    '/api/documents/:docId/records',
    bodyLimit({ maxSize: MAX_RECORDS_BATCH * (MAX_RECORD_BYTES + 1024), onError: (c) => c.json({ error: 'too_large' }, 413) }),
    async (c) => {
      let body: { ops?: unknown };
      try {
        body = (await c.req.json()) as { ops?: unknown };
      } catch {
        return c.json({ error: 'invalid_body', message: 'JSON parse failed' }, 400);
      }
      if (typeof body !== 'object' || body === null) return c.json({ error: 'invalid_body', message: 'Send { ops: [...] }.' }, 400);
      const user = c.get('user');
      const out = await writeRecords(c.req.param('docId'), user, body.ops, attributionFor(user));
      return out.ok ? c.json(out.value) : refused(c, out);
    },
  );

  /** The published SVG people see (their label edits applied) or a PNG. */
  app.get('/api/widgets/:widgetId/image', async (c) => {
    const theme = c.req.query('theme') === 'dark' ? 'dark' : 'light';
    const format = c.req.query('format') === 'png' ? 'png' : 'svg';
    const out = await widgetImage(c.get('user'), c.req.param('widgetId'), theme, format);
    if (!out.ok) return refused(c, out);
    c.header('Cache-Control', 'private, no-cache');
    c.header('X-Content-Type-Options', 'nosniff');
    if ('png' in out.value) {
      c.header('Content-Type', 'image/png');
      return c.body(new Uint8Array(out.value.png));
    }
    // Allowlisted markup only (widgets/serialize.ts); opened directly, it runs nothing.
    c.header('Content-Type', 'image/svg+xml; charset=utf-8');
    c.header('Content-Security-Policy', "default-src 'none'");
    return c.body(out.value.svg);
  });
}
