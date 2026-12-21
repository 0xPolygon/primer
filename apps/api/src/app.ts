import type { Database } from '@primer/db';

import { readFile } from 'node:fs/promises';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';

import type { ApiTokenScope, Provenance } from '@polygonlabs/primer-api-types';

import type { OktaAdapter } from './auth/okta.ts';
import type {UserResolver} from './auth/resolver.ts';
import type { ServiceAccountClaimSetting } from './auth/serviceAccountClaim.ts';
import type { Notifier } from './notifications/notifier.ts';
import type {DatabaseCheck} from './routes/health.ts';
import type { Storage } from './storage/types.ts';

import { parseAdminEmails } from './auth/admin.ts';
import { csrfMiddleware } from './auth/csrf.ts';
import { hostedPlatform } from './auth/oauth/clients.ts';
import { registerOAuthRoutes } from './auth/oauth/routes.ts';
import { mockResolver  } from './auth/resolver.ts';
import { scopeMiddleware } from './auth/scopes.ts';
import { logger as appLogger } from './logger.ts';
import { registerMcpRoute } from './mcp/routes.ts';
import { agentHeaderMiddleware } from './middleware/agentHeader.ts';
import { authMiddleware } from './middleware/auth.ts';
import { registerAdminRoute } from './routes/admin.ts';
import { registerAuthRoutes } from './routes/auth.ts';
import { registerAuthorizationRoutes } from './routes/authorizations.ts';
import { registerCollaboratorRoutes } from './routes/collaborators.ts';
import { registerCommentRoutes } from './routes/comments.ts';
import { registerCompanionRoute } from './routes/companion.ts';
import { registerDevFixtureRoute } from './routes/devFixture.ts';
import { registerDocumentFolderRoutes } from './routes/documentFolder.ts';
import { registerDocumentRoutes } from './routes/documents.ts';
import { registerEventRoutes } from './routes/events.ts';
import { registerExternalShareRoutes } from './routes/externalShare.ts';
import { registerExternalShareAdminRoutes } from './routes/externalShareAdmin.ts';
import { registerFolderRoutes } from './routes/folders.ts';
import { registerHealthRoutes  } from './routes/health.ts';
import { registerLibraryRoute } from './routes/library.ts';
import { registerMeRoute } from './routes/me.ts';
import { registerMermaidAssetRoute } from './routes/mermaidAsset.ts';
import { registerMockAuthRoutes } from './routes/mockAuth.ts';
import { registerServiceAccountRoutes } from './routes/serviceAccounts.ts';
import { registerThreadRoutes } from './routes/threads.ts';
import { registerTokenRoutes } from './routes/tokens.ts';
import { registerUploadRoute } from './routes/upload.ts';
import { registerUserRoutes } from './routes/users.ts';
import { registerVersionContentRoute } from './routes/versionContent.ts';
import { registerVersionRoutes } from './routes/versions.ts';

/** The principal a request acts for, and how it reached Primer. */
export type AuthUser = { id: string; email: string; displayName: string; via: Provenance };

export type AppVariables = {
  user: AuthUser;
  authMethod?: 'bearer' | 'cookie' | 'mock';
  /** Always set for a bearer (every key and grant is scoped); absent for a
   *  session. See auth/scopes.ts. */
  tokenScopes?: readonly ApiTokenScope[];
  /** The bearer's credential; absent for a session. `id` is api_tokens.id or
   *  the grant id. */
  authorization?: {
    kind: 'api_key' | 'oauth_grant';
    id: string;
    label: string;
    resourcePath?: '/' | '/mcp';
  };
  /** Set on a recheck of an open connection: resolve, don't slide the session. */
  validateOnly?: boolean;
  /** A session cookie to send with the response (the session slid). */
  setCookie?: string;
};

export interface AppDeps {
  db: Database;
  storage: Storage;
  notifier: Notifier;
  userResolver?: UserResolver;     // defaults to mockResolver (tests + dev)
  oktaAdapter?: OktaAdapter;            // NEW
  authCookieName?: string;              // NEW; defaults to 'primer_sid'
  authStateCookieName?: string;         // NEW; defaults to 'primer_auth_state'
  authBaseUrl?: string;                 // base URL; also the OAuth issuer
  serviceAccountClaim?: ServiceAccountClaimSetting; // flags a principal at sign-in; unset flags nobody
  adminEmails?: string[];               // normalized allowlist; defaults to ADMIN_EMAILS env
  checkDatabase?: DatabaseCheck;        // /api/ready probe; defaults to `select 1`
}

export function createApp(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const app = new Hono<{ Variables: AppVariables }>();

  const issuer = (
    process.env.OAUTH_ISSUER ??
    deps.authBaseUrl ??
    process.env.AUTH_BASE_URL ??
    ''
  ).replace(/\/$/, '');

  // A half-set hosted platform config fails here, at start-up.
  hostedPlatform();

  const resolver = deps.userResolver ?? mockResolver;
  app.use('*', authMiddleware(resolver, issuer.length > 0 ? { issuer } : undefined));
  app.use('*', agentHeaderMiddleware);
  app.use('*', scopeMiddleware);
  app.use('*', csrfMiddleware);

  app.use('*', async (c, next) => {
    const start = Date.now();
    await next();
    const ms = Date.now() - start;
    appLogger.info(
      {
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        ms,
        user_id: c.get('user')?.id,
      },
      'request'
    );
  });

  registerHealthRoutes(app, { checkDatabase: deps.checkDatabase });
  registerUploadRoute(app, deps);
  registerDocumentRoutes(app, deps);
  registerCollaboratorRoutes(app, deps);
  registerExternalShareAdminRoutes(app, deps);
  registerVersionContentRoute(app, deps);
  registerExternalShareRoutes(app, deps);
  registerCompanionRoute(app, deps);
  registerMermaidAssetRoute(app, deps);
  registerThreadRoutes(app, deps);
  registerCommentRoutes(app, deps);
  registerEventRoutes(app, { db: deps.db, resolver });
  registerFolderRoutes(app, deps);
  registerDocumentFolderRoutes(app, deps);
  registerLibraryRoute(app, deps);
  registerAdminRoute(app, deps);
  registerVersionRoutes(app, deps);
  registerAuthRoutes(app, deps);
  const adminEmails = deps.adminEmails ?? parseAdminEmails(process.env.ADMIN_EMAILS);
  registerMeRoute(app, { adminEmails, db: deps.db });
  registerUserRoutes(app, deps);
  registerTokenRoutes(app, deps);
  registerServiceAccountRoutes(app, { adminEmails, db: deps.db });
  registerAuthorizationRoutes(app, deps);

  if (issuer.length > 0) {
    registerOAuthRoutes(app, {
      issuer,
      sessionCookieName: deps.authCookieName ?? 'primer_sid',
      db: deps.db,
    });
    registerMcpRoute(app, {
      db: deps.db,
      storage: deps.storage,
      notifier: deps.notifier,
      apiBaseUrl: issuer,
    });
  }

  if (process.env.NODE_ENV !== 'production') {
    registerDevFixtureRoute(app, deps);
    // Mock-persona selector: strictly inside BOTH gates — dev only AND mock
    // auth only. index.ts already refuses AUTH_MODE=mock in production at
    // boot; this repeats the check so the route can never be registered by
    // any other composition path. Under AUTH_MODE=okta it does not exist.
    if ((process.env.AUTH_MODE ?? '').toLowerCase() === 'mock') {
      registerMockAuthRoutes(app, deps);
    }
  }

  // Production: serve the built SPA. Dev: Vite handles this at :5173, skip.
  if (process.env.SERVE_STATIC === '1') {
    // Default: resolve relative to this source file so the path is correct
    // regardless of cwd (the repo root or the package dir).
    const here = dirname(fileURLToPath(import.meta.url));
    const staticRoot = process.env.STATIC_ROOT ?? resolvePath(here, '../../web/dist');
    // Brand assets are fetched from inside the sandboxed artifact iframe,
    // whose opaque origin makes every @font-face request cross-origin
    // (Origin: null) — without ACAO the fonts silently fall back to the
    // system stack. The files are contract-named and immutable (see
    // web/public/brand/README.md), so cache them hard.
    app.use('/brand/*', async (c, next) => {
      await next();
      c.res.headers.set('Access-Control-Allow-Origin', '*');
      c.res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    });
    app.use('/*', serveStatic({ root: staticRoot }));
    app.get('/*', async (c) => {
      const p = c.req.path;
      if (p.startsWith('/api/') || p.startsWith('/auth/') || p.startsWith('/companion/')) {
        return c.notFound();
      }
      // Only fall back to index.html for routes (no file extension after the last /).
      // Missing assets like /assets/foo.js stay as 404 so we don't mask bad bundle paths.
      const last = p.slice(p.lastIndexOf('/') + 1);
      if (last.includes('.')) return c.notFound();
      try {
        const html = await readFile(resolvePath(staticRoot, 'index.html'), 'utf-8');
        return c.html(html);
      } catch {
        return c.text('SPA build missing', 500);
      }
    });
  }

  return app;
}
