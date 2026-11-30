import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * The y/hub routes a browser may reach under /hub/ (same origin, so the
 * session cookie rides along): the live socket and the history routes
 * BlockNote's version sidebar reads or writes. Patch, rollback, prune,
 * delete and recheck stay private to Primer. y/hub's permission objects
 * refuse them too (apps/api/src/live/access.ts); this is the second layer.
 * Production ingress mirrors this list (docs/self-host.md).
 */
function hubRouteAllowed(method: string | undefined, url: string | undefined): boolean {
  const route = /^\/hub\/api\/([A-Za-z0-9_-]+)\/v1\//.exec((url ?? '').split('?')[0]);
  if (!route) return false;
  const name = route[1];
  if (name === 'ws') return method === 'GET';
  if (name === 'ydoc' || name === 'activity' || name === 'changeset') return method === 'GET';
  if (name === 'version') return ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method ?? '');
  return false;
}

/** Headers only Primer may send to y/hub. */
const PRIVATE_HUB_HEADERS = ['x-primer-internal', 'x-primer-actor'];

// The API to proxy to; API_PORT lets side-by-side dev stacks and the browser
// tests keep clear of each other.
const API = `http://localhost:${process.env.API_PORT ?? '3000'}`;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': API,
      '/companion': API,
      '/auth': API,
      // Restoring a version: Primer checks the body and forwards it (routes/live.ts).
      '/hub/api/rollback/': API,
      '/hub/': {
        target: `http://localhost:${process.env.YHUB_PORT ?? '4400'}`,
        ws: true,
        // Keep Host: y/hub admits a cookie-carrying browser only when its
        // Origin names the Host it sees (same origin).
        changeOrigin: false,
        rewrite: (path) => path.replace(/^\/hub/, ''),
        bypass: (req) => (hubRouteAllowed(req.method, req.url) ? undefined : false),
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => PRIVATE_HUB_HEADERS.forEach((h) => proxyReq.removeHeader(h)));
          proxy.on('proxyReqWs', (proxyReq) => PRIVATE_HUB_HEADERS.forEach((h) => proxyReq.removeHeader(h)));
        },
      },
    },
  },
});
