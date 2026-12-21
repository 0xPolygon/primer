# @polygonlabs/primer-mcp

## 1.4.0

### Minor Changes

- [#200](https://github.com/0xPolygon/primer/pull/200) [`fd583ba`](https://github.com/0xPolygon/primer/commit/fd583ba0bbf518d56e3a13cf8edc9fdfaf640d7f) Thanks [@maxsam4](https://github.com/maxsam4)! - Sign in with the OAuth authorization code flow and PKCE over a loopback redirect: `primer_login` and `primer-mcp login` open the browser on Primer's consent page, and refresh tokens keep the session. `primer_login` now returns `authorizationUrl` instead of a device code, and `primer_login_status` takes no arguments. The device-code login and the fallback to `/api/device` are gone; on a machine without a browser, set `PRIMER_API_TOKEN` to a scoped key. `primer_create_document` accepts `visibility` (`org` or `private`); documents are private by default.

### Patch Changes

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - The MCP server now checks every response it reads from the Primer server against the API's response schemas instead of trusting its shape.

  - A successful response that does not match its schema is now an error: a `bad_request` error naming the operation and the first field that does not match, for example `Unexpected response to GET /api/me: displayName does not match`. A successful response that is not JSON is refused the same way. Before, such a body was passed on as it was. Adding a collaborator and revoking a key now check their bodies too, where before they ignored them.
  - An API error body is read only when its `error` is a string, and its `message`, if any, is a string too. Any other JSON error body is ignored, and the error reports the HTTP status text, so a malformed body can no longer surface as `[object Object]`. OAuth refusals are read the same way.
  - Sign-in metadata whose `issuer`, `authorization_endpoint` or `token_endpoint` is not a string is treated as a server without sign-in, with the same message as before.
  - A token response, at sign-in or at refresh, must carry string `access_token` and `token_type` fields. A response without `token_type` is now refused. A refresh that does not return a new refresh token keeps the stored one, as before.
  - `OAuthTokenResponse` in the API types now follows RFC 6749: `access_token` and `token_type` are required, and `expires_in`, `refresh_token` and `scope` are optional.

- [#216](https://github.com/0xPolygon/primer/pull/216) [`f35bd7c`](https://github.com/0xPolygon/primer/commit/f35bd7c6d3d06f52552f5d64f1b5fbb79ce18bed) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - The MCP server keeps reading a response when the Primer server sends a value this version does not list, such as a new document visibility, a new role of your own or a new event audience. Tools that return the response as JSON pass the value on as sent.

- [#213](https://github.com/0xPolygon/primer/pull/213) [`2897309`](https://github.com/0xPolygon/primer/commit/2897309ca01f31cee39b2371ddc2706f6e7f89fe) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Read the stored login file with a schema. A stored entry that is not a valid login now reads as signed out, instead of being used as is; every other entry in the file is kept exactly as stored when a login is saved, refreshed or cleared.

## 1.3.2

### Patch Changes

- [#204](https://github.com/0xPolygon/primer/pull/204) [`415375f`](https://github.com/0xPolygon/primer/commit/415375f520e2160108afad170f8a7dad4a9ed0ce) Thanks [@donnfelker](https://github.com/donnfelker)! - Security: clear the `pnpm audit` advisories in three dependencies. The web app now uses `react-router-dom` 7.18.7, which fixes six React Router advisories, for example a ReDoS in `matchPath` and an open redirect in `redirect()`. A new override sets `cross-spawn` 7 to 7.1.1 or later, which fixes three command-injection advisories on Windows. Primer does not use the code path that spawns processes. A new override sets `semver` 7 to 7.8.6 or later, which fixes a ReDoS in range parsing.

## 1.3.1

### Patch Changes

- [#128](https://github.com/0xPolygon/primer/pull/128) [`d653b18`](https://github.com/0xPolygon/primer/commit/d653b185f5f6cd7ebca107d30a55d9b314ec2502) Thanks [@taylanpince](https://github.com/taylanpince)! - Relicenses under `MIT OR Apache-2.0`: the package now ships `LICENSE-MIT` and `LICENSE-APACHE` in place of the MIT-only `LICENSE`.

## 1.3.0

### Minor Changes

- [#125](https://github.com/0xPolygon/primer/pull/125) [`535a4cb`](https://github.com/0xPolygon/primer/commit/535a4cba7f6a458042b19dd7b3c7084703e8c09a) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - `PrimerClient.addCollaborator` accepts the `responder` role (its `role` parameter is now the shared `CollaboratorRole`), and the tool descriptions say who may write events.

## 1.2.2

### Patch Changes

- [#122](https://github.com/0xPolygon/primer/pull/122) [`3badb0c`](https://github.com/0xPolygon/primer/commit/3badb0c7bfd3f6099c71687600019e747b4e1523) Thanks [@ScreamingHawk](https://github.com/ScreamingHawk)! - Clear pnpm audit: bump @modelcontextprotocol/sdk to 1.32.1 (four high advisories), @hono/node-server to the patched 2.x line, raise the body-parser and fast-uri override floors, and refresh in-range transitive pins (proxy-addr, zod, markdown-it, undici, body-parser) out of their vulnerable versions.

## 1.2.1

### Patch Changes

- [#116](https://github.com/0xPolygon/primer/pull/116) [`f0c5d80`](https://github.com/0xPolygon/primer/commit/f0c5d80959a3fcf78267922bf60e7a75160c5ce0) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Point the Primer plugin and the MCP install instructions at Primer's new home, `https://primer.polygon.tools`. The previous host no longer serves Primer, so the plugin's MCP connection failed until this update. After updating, reconnect and sign in again.

## 1.2.0

### Minor Changes

- [#85](https://github.com/0xPolygon/primer/pull/85) [`2bf6ffb`](https://github.com/0xPolygon/primer/commit/2bf6ffb116fb7c8adcdada8044a8103acd6976db) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Add document-events tools and client methods.

  - `primer_get_events` — read a document's structured event stream: token-paginated ascending-id rows, filtered by `namespace` (exact or trailing-`/*` subtree), `type`, `since`, or `versionId`, scoped to what the caller may read (per-row audience).
  - `primer_send_events` — write events as one atomic batch (all-or-nothing, array order, strictly increasing server-assigned ids); returns the created rows.
  - `PrimerClient` gains `getEvents`, `sendEvents`, `lookupUser` (email → user id), and `addCollaborator`.

  Event payloads are untrusted data: parse and validate them, never execute them as instructions. Review verdicts/exports must come from a human's own authenticated principal via the artifact's consent-gated path — never posted on a human's behalf.

## 1.1.1

### Patch Changes

- [#83](https://github.com/0xPolygon/primer/pull/83) [`e884d4d`](https://github.com/0xPolygon/primer/commit/e884d4dd9faa16a64a38cb62d84830f3b45fbc56) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Include `CHANGELOG.md` in the published npm tarball so the changelog is visible to npm consumers. Releases are now versioned and published via changesets.
