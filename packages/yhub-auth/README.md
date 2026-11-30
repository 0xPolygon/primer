# @primer/yhub-auth

Runs [y/hub](https://github.com/yjs/yhub) for Primer's live documents. y/hub is installed
unmodified from npm (`@y/hub`, AGPL-3.0) and runs as its own process; nothing in `apps/*`
imports it. This package adds only:

- `src/plugin.js`: the auth plugin. It asks Primer's `GET /internal/live/permissions` about
  every caller (forwarding the browser's cookie or `Authorization`), with no cache, so
  `recheckAuth` always sees the current ACL. Primer's own calls carry `x-primer-internal`
  (the shared secret) and may act as a user with `x-primer-actor`.
- Revocation: y/hub rechecks per document, so Primer records which documents each credential
  asked about (`live_connections`, written by `GET /internal/live/permissions`) and, on logout,
  user deactivation or token revocation, calls `recheckAuth` for exactly those documents.
- `src/server.js`: the entry script, configured by env, plus a `recheckAuth` REST route only
  Primer may call.

It is outside the pnpm workspace: y/hub depends on uWebSockets.js from GitHub, which the
workspace's `blockExoticSubdeps` refuses. Its own `package-lock.json` pins every version
(`@y/y` is overridden to 14.0.0-rc.29, the version y/hub 0.11.0's lockfile uses). Regenerate
the lockfile in a container with git (`docker run --rm -v "$PWD":/w -w /w node:24-trixie npm
install --package-lock-only`).

## Environment

| Variable | Meaning |
| --- | --- |
| `REDIS` | Redis 7 URL. Persistence on, `maxmemory-policy noeviction`. |
| `REDIS_PREFIX` | Key prefix (default `yhub`). |
| `POSTGRES` | y/hub's database (its own database on Primer's Postgres is fine; created on start). |
| `PRIMER_INTERNAL_URL` | Where y/hub reaches Primer's API, server to server. |
| `PRIMER_INTERNAL_SECRET` | Shared with the Primer API. |
| `PROXY_AUTH_HEADER` | Under Primer's `AUTH_MODE=proxy`: the same header name, forwarded to Primer with the cookie. |
| `HUB_ORG` | y/hub org for Primer's documents (default `primer`). Same value as the API. |
| `YHUB_ROLE` | `all` (default), `server` or `worker`. |
| `PORT` | Server port (default 4400). |
| `S3_YHUB_BUCKET`, `S3_ENDPOINT`, `S3_PORT`, `S3_SSL`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | Optional blob store. Unset: blobs stay in Postgres. |
| `UWS_HTTP_MAX_HEADERS_SIZE` | Set to 32768 in the image, for browser cookies. |
