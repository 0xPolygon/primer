# Self-hosting Primer

Primer runs as four containers: the app (the API, which also serves the web
app), Postgres, and y/hub with Redis for live documents (below). Documents are stored on a volume. Sign-in is delegated to a
reverse proxy you already run (AUTH_MODE=proxy), so Primer needs no identity
provider of its own.

## Quick start

```bash
cp .env.selfhost.example .env      # edit it
docker compose -f docker-compose.selfhost.yml up -d --build
```

The app listens on `127.0.0.1:3000` (`PRIMER_PORT` to change). Database
migrations run each time the app container starts, and a failed migration
fails the container. `/api/health` is liveness, `/api/ready` checks the
database. Back up the `primer-pg` and `primer-blobs` volumes.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `POSTGRES_PASSWORD` | yes | Password for the bundled Postgres (URL-safe characters: y/hub takes it in a URL) |
| `PRIMER_INTERNAL_SECRET` | yes | Shared by the API and y/hub (live documents) |
| `AUTH_BASE_URL` | yes | Public URL of the instance (secure cookies, links in emails, OAuth issuer for MCP) |
| `AUTH_MODE` | yes | `proxy` for this guide (also `okta`, or `mock` for local dev) |
| `ADMIN_EMAILS` | no | Comma-separated admin emails (shows the usage stats page in the UI; the flag is not an access control) |
| `PROXY_AUTH_HEADER` | proxy mode | Request header carrying the identity JWT (e.g. `x-identity`) |
| `PROXY_AUTH_PUBLIC_KEY` | one of | PEM public key (SPKI) that verifies the JWT: Ed25519, RSA or EC. `\n` escapes are accepted |
| `PROXY_AUTH_JWKS_URL` | one of | URL of a JWKS the proxy publishes (cached, keys rotate). Must be `https://` (`http://` only for localhost) |
| `PROXY_AUTH_ISSUER` | proxy mode | Required `iss` |
| `PROXY_AUTH_AUDIENCE` | proxy mode | Required `aud` |
| `PROXY_AUTH_MAX_TOKEN_AGE_SEC` | no | Oldest accepted token by `iat`, in seconds (default 300). Raise it for a proxy that reuses one token for a whole session (Cloudflare Access: up to your session length) |
| `MAILGUN_API_KEY`, `EMAIL_FROM` | no | Email notifications. Without them nothing is emailed, and external-share one-time codes (which are emailed) are unavailable. `MAILGUN_DOMAIN`, `MAILGUN_API_BASE_URL` optional |

Everything else in the [README configuration table](../README.md#configuration)
applies too.

## Proxy sign-in (AUTH_MODE=proxy)

Put a reverse proxy in front of Primer that authenticates people however you
like (SSO, mTLS, a Cloudflare Access policy, oauth2-proxy...) and forwards a
short-lived signed JWT in a header. Primer verifies it on every request:
signature, `iss`, `aud`, `exp` and `iat` (30 s clock skew; a token issued
more than `PROXY_AUTH_MAX_TOKEN_AGE_SEC`, default 5 minutes, ago is refused). Tokens with `alg: none` or
symmetric algorithms are rejected.

Claims:

- `iat` (required): when the token was issued.
- `sub` (required): the stable user id. People are keyed by it. The Primer user id is `proxy:<sub>`, so a token can never collide with (or overwrite) the built-in service user or users from another auth mode.
- `email` (optional): shown to collaborators and matched against `ADMIN_EMAILS`.
  Defaults to `<sub>@proxy.invalid`.
- `name` (optional): display name. Defaults to `sub`.

The user row is created or updated on first sight. Behaviour you can rely on:

- Permissions are unchanged: document visibility, collaborator roles, owner and
  admin checks are all enforced by Primer for the user the token names.
- Browser requests keep CSRF protection (`X-Primer-Csrf`, which the web app
  sends). A request with no valid token gets 401; browsers see a plain
  "Sign-in required" page rather than an OIDC redirect.
- `Authorization: Bearer primer_pat_...` service/API tokens and OAuth tokens
  (used by agents and the MCP server) keep working without an identity header,
  so the proxy must let those requests through to Primer.
- The proxy must strip any client-supplied copy of the identity header and set
  its own. Primer should only be reachable through the proxy (the compose file
  publishes it on loopback only).

Example with Cloudflare Access (header `Cf-Access-Jwt-Assertion`, JWKS at the
team domain, `aud` is the application's AUD tag):

```
AUTH_MODE=proxy
PROXY_AUTH_HEADER=cf-access-jwt-assertion
PROXY_AUTH_JWKS_URL=https://<team>.cloudflareaccess.com/cdn-cgi/access/certs
PROXY_AUTH_ISSUER=https://<team>.cloudflareaccess.com
PROXY_AUTH_AUDIENCE=<application AUD tag>
# Cloudflare reuses one assertion for the whole session, so allow its age:
PROXY_AUTH_MAX_TOKEN_AGE_SEC=86400
```

Example minting a token yourself (Node, with `jose`), e.g. from a small auth
sidecar. Generate an Ed25519 key pair once and give Primer the public half:

```js
import { SignJWT } from 'jose';
const jwt = await new SignJWT({ email: 'ada@example.com', name: 'Ada' })
  .setProtectedHeader({ alg: 'EdDSA' })
  .setSubject('user-123')
  .setIssuer('https://sso.example.com')
  .setAudience('primer')
  .setIssuedAt()
  .setExpirationTime('5m')
  .sign(privateKey);
// proxy forwards:  x-identity: <jwt>
```

## Switching an existing Okta install to proxy mode

Okta users are stored under their Okta `sub`; proxy users are stored as
`proxy:<sub>`. After the switch the same person is a **new user**: documents
they own, their collaborator memberships, comments and tokens stay with the old
id. Re-key the old users before anyone signs in through the proxy (if a person
has already signed in, delete their new `proxy:` row first, or the update below
collides on it). Back up the database first, then fill in the mapping and run it
with `psql` (the bundled Postgres user is a superuser, which `session_replication_role`
needs). It rewrites every column that references `users(id)`:

```sql
BEGIN;
SET LOCAL session_replication_role = replica;  -- skip FK checks while ids are rewritten
CREATE TEMP TABLE id_map (old_id text PRIMARY KEY, new_id text NOT NULL);
-- old Okta sub  ->  proxy:<the sub your proxy will send>
INSERT INTO id_map VALUES ('00u1abcdEXAMPLE', 'proxy:ada@example.com');
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT k.conrelid::regclass AS tbl, a.attname AS col
    FROM pg_constraint k
    JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
    WHERE k.contype = 'f' AND k.confrelid = 'users'::regclass
  LOOP
    EXECUTE format('UPDATE %s SET %I = m.new_id FROM id_map m WHERE %I = m.old_id', r.tbl, r.col, r.col);
  END LOOP;
  UPDATE users u SET id = m.new_id FROM id_map m WHERE u.id = m.old_id;
END $$;
COMMIT;
```

Find each person's old id with `SELECT id, email FROM users;`. Mapping by email
is fine when your proxy's `sub` is the email address; otherwise use whatever
`sub` it issues.

## Signing out

`POST /auth/logout` only clears Primer's own session cookie. In proxy mode the
identity comes from the proxy on every request, so that does not end the
upstream session and the user is still signed in. Users sign out at the proxy,
for example `https://<team>.cloudflareaccess.com/cdn-cgi/access/logout` for
Cloudflare Access or `/oauth2/sign_out` on oauth2-proxy.

## Optional: email

Set `MAILGUN_API_KEY` and `EMAIL_FROM` (and `AUTH_BASE_URL`) to send comment
notifications and external-share codes. With none set Primer logs a warning and
sends no email.

## Notes

Primer was built for one organization and some interface text still says
"Polygon". Primer's API is stateless: run as many replicas as you like, with
rolling updates. Postgres and object storage hold all state.

## Live documents

Live documents are served by [y/hub](https://github.com/yjs/yhub), which runs next to the
Primer API as its own container (`packages/yhub-auth`), with Redis. y/hub keeps its tables in
a `yhub` database on Primer's Postgres.

Start it with the rest of the stack:

```sh
pnpm db:up
pnpm hub:up          # redis + yhub from docker-compose.yml
```

Set on the **Primer API**:

| Variable | Value |
| --- | --- |
| `YHUB_URL` | y/hub's private URL, e.g. `http://localhost:4400` |
| `PRIMER_INTERNAL_SECRET` | a long random string, the same on y/hub |
| `HUB_ORG` | optional, default `primer` |

Set on **y/hub**: `PRIMER_INTERNAL_URL` (the API's private URL), `PRIMER_INTERNAL_SECRET`,
`REDIS`, `POSTGRES` (see `packages/yhub-auth/README.md`).

Redis holds edits until y/hub's worker persists them: turn persistence on and use
`maxmemory-policy noeviction` (the compose file does both).

### The `/hub/` route

Browsers reach y/hub on Primer's own origin under `/hub/`, so the session cookie rides
along and y/hub's same-origin check passes. Route `/hub/*` to y/hub with the `/hub` prefix
stripped and the `Host` header kept, and forward **only**:

| Path (after `/hub`) | Methods |
| --- | --- |
| `/api/ws/v1/…` | GET (WebSocket upgrade) |
| `/api/ydoc/v1/…`, `/api/activity/v1/…`, `/api/changeset/v1/…` | GET |
| `/api/version/v1/…` | GET, POST, PUT, PATCH, DELETE |

Route `POST /hub/api/rollback/v1/…` (restoring a version) to the **Primer API**, path
unchanged: Primer lets owners and editors restore by time range only and forwards it.
Under `AUTH_MODE=proxy`, add the identity header on `/hub/` too (y/hub forwards it to Primer).
Refuse everything else (patch, prune, delete, updated, recheckAuth), and strip
the `x-primer-internal` and `x-primer-actor` request headers. y/hub's permission objects
refuse those routes to browsers anyway; the proxy is the second layer. In development
Vite does this (`apps/web/vite.config.ts`). Never expose y/hub's port publicly.

Leave `LIVE_RUN_UNDO` unset: undoing an agent's run (y/hub rollback by attribution) also
deletes text a person typed inside a block the agent inserted.

The browser asks `GET /api/documents/:id/live` for `{ wsUrl, room, historyUrl }`, as
same-origin `/hub/` paths.
