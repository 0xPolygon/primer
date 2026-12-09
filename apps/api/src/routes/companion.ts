import type { Hono } from 'hono';
import type { AppVariables } from '../app.ts';
import { companionScript } from '../companion/asset.ts';

export function registerCompanionRoute(app: Hono<{ Variables: AppVariables }>): void {
  // New pages load /companion/v1.js?v=<hash of this script>: that URL is
  // cached for good. Any other URL (stored pages from before a deploy) is
  // revalidated on every load, so it never runs a previous script.
  app.get('/companion/v1.js', (c) => {
    const { body, hash } = companionScript();
    const etag = `"${hash}"`;
    const current = c.req.query('v') === hash;
    const headers = {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': current ? 'public, max-age=31536000, immutable' : 'no-cache',
      etag,
    };
    if (!current && c.req.header('if-none-match') === etag) return new Response(null, { status: 304, headers });
    return new Response(body, { status: 200, headers });
  });
}
