# Self-hosting Primer

Primer runs as two containers: the app (the API, which also serves the web
app) and Postgres. Documents are stored on a volume. People sign in through
your OpenID Connect provider; software acting for them (MCP clients, CLIs,
scripts) uses OAuth grants or scoped API keys.

## Quick start

```bash
cp .env.selfhost.example .env      # edit it
docker compose -f docker-compose.selfhost.yml up -d --build
```

The app listens on `127.0.0.1:3000` (`PRIMER_PORT` to change); put your
TLS-terminating reverse proxy in front of it. Database migrations run each
time the app container starts, and a failed migration fails the container.
`/api/health` is liveness, `/api/ready` checks the database. Back up the
`primer-pg` and `primer-blobs` volumes.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `POSTGRES_PASSWORD` | yes | Password for the bundled Postgres |
| `AUTH_BASE_URL` | yes | Public URL of the instance (sign-in redirects, secure cookies, links in emails, OAuth issuer for MCP) |
| `OKTA_ISSUER` | yes | Your OIDC issuer URL. Any standard OpenID Connect provider works; the variable names say Okta for historical reasons |
| `OKTA_CLIENT_ID`, `OKTA_CLIENT_SECRET` | yes | The OIDC client Primer signs in with |
| `ADMIN_EMAILS` | no | Comma-separated admin emails (the usage stats page and the service-token section of `/settings/tokens`) |
| `MAILGUN_API_KEY`, `EMAIL_FROM` | no | Email notifications. Without them nothing is emailed, and external-share one-time codes (which are emailed) are unavailable. `MAILGUN_DOMAIN`, `MAILGUN_API_BASE_URL` optional |

Everything else in the [README configuration table](../README.md#configuration)
applies too. The compose file sets `AUTH_MODE=okta`.

## Sign-in (OIDC)

Register an OIDC client with your provider:

- redirect URI `<AUTH_BASE_URL>/auth/callback`;
- scopes `openid profile email` (Primer uses standard discovery);
- the authorization-code flow with a client secret sent in the token request body (`client_secret_post`).

A person's Primer user id is the provider's `sub`, created or updated on first
sign-in. Keep `sub` stable: a new `sub` is a new user.

`AUTH_MODE=proxy` (sign-in through a reverse proxy's signed header) was
removed; the app refuses to start with it. An install that used it keeps its
users: point an OIDC issuer at the same people and have it emit their existing
Primer ids (`proxy:<sub>`) as `sub`, so nobody gets a second account.

## Agents, scripts and service accounts

Software never signs in as a person. It acts through an authorization the
person approved:

- **MCP clients** (claude.ai, the `@polygonlabs/primer-mcp` CLI) connect with
  OAuth. The person approves a named grant with the scopes it may use.
- **Scripts and CLIs** use API keys minted under Settings → API tokens, each
  with explicit scopes.
- **Service accounts and keys from configuration** come from
  `primer provision` (see [docs/operations/provision.md](operations/provision.md)),
  which is safe to run on every start.

Every write records which grant or key made it, and Settings lists and revokes
them.

## Optional: email

Set `MAILGUN_API_KEY` and `EMAIL_FROM` (and `AUTH_BASE_URL`) to send comment
notifications and external-share codes. With none set Primer logs a warning and
sends no email.

## Notes

Primer was built for one organization and some interface text still says
"Polygon". Primer's API is stateless: run as many replicas as you like, with
rolling updates. Postgres and object storage hold all state.
