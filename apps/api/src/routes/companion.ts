import type { Hono } from 'hono';
import type { AppVariables } from '../app.ts';
import { companionScript } from '../companion/asset.ts';

export function registerCompanionRoute(app: Hono<{ Variables: AppVariables }>): void {
  // Pages load it as /companion/v1.js?v=<hash> (companionScript().url).
  app.get('/companion/v1.js', (c) => {
    return new Response(companionScript().body, {
      status: 200,
      headers: {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      },
    });
  });
}
