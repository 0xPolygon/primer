# The upgrade test

`pnpm --filter @primer/api run test:upgrade` answers one question for a branch that
changes the database: does the data the last release wrote come through this branch's
migrations the way we meant it to?

## What the run does

1. It picks the old version: the highest `@primer/api@*` tag merged into `HEAD` that is
   not a pre-release (no `-` in the version) and is not `HEAD` itself. It prints the tag.
2. It checks the table (below) before it builds anything: a file in
   `apps/api/image-tests/upgrade/expected/` for any other old version fails the run with
   "stale table".
3. It builds the old version's image from its tag (`git archive <tag> | docker build …`) and
   this branch's image from the working tree, and starts Postgres, a storage emulator and a
   stand-in identity provider (see "Sign-in") on a network of its own.
4. It starts the old image as production runs it (`NODE_ENV=production`, `AUTH_MODE=okta`;
   the run prints both values for each version as Docker reports them). The three people of the
   provider's table, `seed-owner`, `seed-reviewer` and `seed-stranger`, sign in through the
   provider. Through that version's HTTP API only, the first two create one of everything a
   person can create there (`image-tests/upgrade/seed.ts`); the stranger creates nothing and is
   given no role. The seed makes: API keys with and without scopes for each of the two, and
   a key from the old device login (authorize, approve as a person, trade the code for a key);
   a key that is used once and then revoked; an OAuth grant to a connector (register, authorize,
   approve on the consent page, trade the code and its PKCE verifier for an access and a refresh
   token); a service account with two scoped tokens, one of which is kept; documents that are
   visible to the organisation and private, a second version, threads on both versions with
   replies (one resolved, one resolved and reopened), a collaborator of each role, folders and a
   document in one, an external share with a recipient, and events; a private document that a
   person was added to and then removed from (another person stays on it); and a document that
   is trashed.
5. It answers a fixed list of requests (`image-tests/upgrade/reads.ts`: GET requests, and a few
   writes that are probes of a refusal, see "Credential probes") three times on the
   old version. The first answers are thrown away, because some reads write (opening a
   document records a view). The other two must be equal, apart from the fields in
   `VOLATILE`, which change because time passes or a key was used; each entry says why. If
   they are not equal, the run stops with "the reads are not stable" before the upgrade.
6. It stops the old version and starts this branch's image on the same database. The image's
   start command runs the migrations, exactly as a deploy does; the test runs no SQL against
   Primer's data, and the one statement it does run (through `docker exec`) only creates the
   empty database for the last step.
7. It answers the same reads again, as the same people with the sessions they made on the old
   version (see "Credential probes"). The differences between the last old answers and the new
   ones must equal the table: a difference that no row lists fails the run, and so does a row
   whose difference did not happen. Lists of scopes are compared as sets; everything else
   exactly. Before the upgrade, every credential the seed holds (but the revoked key) is checked
   to answer `GET /api/me` as its owner, and every probe that is read for its status only is
   checked to be refused (see "Credential probes"). A route the old version does not have is read
   on the new one only (see "Routes the last release does not have").
8. Each person signs in again on the new version, with a new session and not the one made
   before, so that the sign-in meets the user the old version wrote; and the connector's access
   token made on the old version still answers `GET /api/me` as its person. (A session made on
   the old version is used by every read as a person, so it needs no check of its own.) Then
   come the post-upgrade actions (see below).
9. Last, it starts this branch's image once more on a second, empty database that the old
   version never touched, and runs the same seed against it (see "The seed is run against this
   branch too"). A create that answers anything but 2xx fails the run and names the step.

Every Docker object is named `primer-upgrade-<run id>-…` and removed at the end, also when
the run fails (an interrupted run is the exception; see "How to run"). Only Primer and the identity provider publish a port, each on `127.0.0.1`. The
test holds no database client: it sees the data only through the API.

## Sign-in

Both versions run with `AUTH_MODE=okta` and sign people in by real HTTP calls: `GET
/auth/login`, the identity provider's authorize endpoint, and `GET /auth/callback`, which writes
the session and the user as it does in production. Sessions, the users a sign-in creates, and the
connector flow (which needs a stored session) are therefore data the upgrade carries, like
everything else the seed makes.

The identity provider is a stand-in, `image-tests/upgrade/idp.ts`. It runs in a container of its
own, `primer-upgrade-<run id>-idp`, built from the Node image Primer is built on
(`NODE_IMAGE` in `apps/api/Dockerfile`), with that one file mounted; it uses Node built-ins
only. It is a stand-in for an external system at its boundary: the test asserts nothing about it,
only about what Primer does with it.

- **Why HTTPS.** Primer's OpenID Connect client accepts only an `https` issuer, and Primer passes
  it no option to change that, so the provider serves HTTPS as a real one does. Its issuer is
  `https://primer-upgrade-<run id>-idp:8443`, its name on the run's network. Each run makes a CA
  and a certificate for that name with the host's `openssl` (the run fails at once without it),
  in a temporary directory removed at the end. The two private keys do not wait for that: the CA's
  key is deleted as soon as it has signed the provider's certificate, and the provider's key as
  soon as the provider answers discovery. Primer trusts the CA through
  `NODE_EXTRA_CA_CERTS` and nothing else about TLS is changed. The harness reaches the provider
  through its published port with the same CA and the issuer's host name, so it checks the
  certificate as Primer does.
- **Why RS256.** ID tokens are signed with RS256 by a key pair the provider makes when it starts,
  and published as a JWKS, as a real provider does. The release under test does not check the
  signature of an ID token (its OpenID Connect client checks them only when asked to), so a
  fault in signature checking cannot be caught here.
- **What the provider checks.** The authorize step records the S256 code challenge and the nonce;
  the token step checks the code verifier and the `redirect_uri`, accepts
  `client_secret_basic` and `client_secret_post`, and returns the nonce in the ID token. The
  person is picked from a fixed table by `login_hint`, which the harness adds to the authorize
  URL Primer redirects to; each has a fixed subject, email and name. `ADMIN_EMAILS` names the
  first.
- **One origin.** Every Primer container of a run publishes the same port on `127.0.0.1` and
  gets the same `AUTH_BASE_URL`, so a session made on the old version is sent to the new one
  as a browser would send it. The session cookie is `Secure` (`COOKIE_SECURE=true`, since
  production serves HTTPS); the harness sends it itself over `http://127.0.0.1`, and each
  sign-in checks the flag and that the server takes the cookie.
- **What stays out.** There is no mock sign-in and no setting that turns TLS, nonce, PKCE or
  signature checks off. Settings production does not use are not set either (the
  service-account claim). What the real identity provider does beyond this (its own sign-in
  page, groups and other claims, its outages) is not covered. The stand-in is simpler than a
  real provider: a subject is a readable name, an ID token carries only a subject, an email and
  a name, and it never refuses a person who is in its table.

## Credential probes

Every old key is used in the read list, so that the run shows what each key can still do and
what changed for it. A key reads routes that need different scopes (users, collaborators, an
external share, its own library); each of those either keeps its status or changes it, and a
change is a row in the table with the line of the specification that says so (for example the key
from the old device login loses `share_external`, so the external share answers it 403, and
managing keys is session-only, so `GET /api/tokens` as a key answers 403). The key from the
old device login also gets a row for its scopes in `GET /api/tokens`. The old `/api/device/*`
routes are gone; the only one that is a GET is read, and its row says 404.

**Every credential the seed holds has at least one probe it is refused on the last release.**
That is each key (the two people's, the device-login key, the revoked key), the connector's
access token and the kept token of the service account. A credential that is only ever shown
working cannot show that it gained access, and a widened key is exactly that. The refused probes
are in `reads.ts` with `statusOnly`: the status is compared and the body is not.

- **Why only the status.** A refusal's wording is part of its answer, and it changes between
  releases (the 403 of a scoped route gained a field naming the missing scope). Nothing the table
  may cite documents the wording, so comparing it would need a row for a change no source
  describes. The status is what a credential's access is made of.
- **What stops `statusOnly` from hiding anything.** The run fails, before the upgrade, if a
  probe marked `statusOnly` is not refused (401, 403 or 404) on the last release: a probe that
  answered 200 there would hide every change to its body. `coverage.spec.ts` fails if a
  credential has no such probe. And a refusal that becomes an answer after the upgrade is a
  difference no row lists, so it fails, with its read named (`(status) was 403, is now 200`).
  If a credential gains access the specification really says it should, the row cites the
  specification. If no source says so, it is a finding for the branch's author, never a row.
- **What the probes use.** A key with no scopes, a key from the old device login and the
  connector's access token are refused `GET /api/admin/stats`, which only a browser session may
  call. A scoped key and the service token are refused `GET /api/users` (the scope `users:read`
  is not theirs), and a key is refused an external share. The revoked key is refused
  `GET /api/me`. The stranger is refused a private document, its content, its list of
  collaborators, its threads (on its version) and its events; the person who was removed is
  refused the document they were removed from and its content; and nobody reads the trashed
  document. The service token is also shown working (the version list of an organisation-visible
  document), and so is the stranger (an organisation-visible document, and the library that
  follows from reading it).
- **Writes.** Every scoped credential (the three scoped keys and the service token) is also
  refused one write, aimed at an id that does not exist, so that nothing can change if it is ever
  let through: a read-only key is refused `DELETE /api/documents/<id>`, the key with
  `documents:write` is refused `POST /api/threads/<id>/resolve` (it has no `comments:write`),
  another read-only key is refused `DELETE /api/comments/<id>`, and the service token is refused
  `POST /api/documents/<id>/events`. The server checks a credential's scopes before any handler
  runs, and a key skips the CSRF check, so a refusal is a 403 and a credential that gained the
  scope is answered 404, because the id does not exist: either way the status changes and the run
  fails. These too are read for their status only, and the run checks the last release refuses
  each. If a planned change really lets a credential do such a write, the status change needs a
  row from one of the four sources; if no source says so, it is a finding for the branch's
  author, never a row from the run.
- **What stops the list of refusals from shrinking.** `coverage.spec.ts` also fails if one of the
  people or states the seed makes (`PEOPLE_AND_STATES` in `seed.ts`: the stranger, the removed
  collaborator, the trashed document) has no probe that is refused. A probe says which it shows
  with `covers` in `reads.ts`.

The kept token of the service account, like every other plaintext credential, lives in the run's
memory only and is never printed; a failure message names the read, and never a body that holds a
credential.

An expired key is not seeded. The last release makes a person's key and a service token with no
expiry, a key from its device login that lasts 90 days, and a connector's access token that lasts
an hour; its API cannot make one that has expired inside a run, and the harness makes no
credential any other way (it holds no database client). A key that has expired is therefore not
covered.

## Routes the last release does not have

`NEW_ROUTE_READS` in `reads.ts` lists GET routes this branch has and the last release does not
(today `GET /api/authorizations`, which lists a person's keys and grants). There is no old
answer to compare with, so the table says, row by row and as literals, what the new answer must
hold, each row with its source: the grant the seed made has the default bundle (specification
line 311). The run reads these routes after the upgrade and checks each row against the answer.
A route here must answer 404 on the last release; once it is released, the run says to move it to
`READS`.

## Reads that compare nothing

A read that answers an empty list on both versions proves nothing: a migration that emptied the
data, or never kept it, would not show. Such a read fails the run and the message names it, unless
it is listed in `EMPTY_BY_DESIGN` in `reads.ts` with the reason it is empty (today the list of
views of the external share: no outside person views the share in the seed). "Empty" means an
empty list, or an object that has list fields and whose list fields are all empty
(`{"views":[],"total":0}`). An entry for a read that is not empty on both versions fails the run
too, so the list cannot outlive its reason. A read that compares only a status is not judged. The
fix for a flagged read is usually to make it ask for something the seed made; a search, for
instance, has to match a name the seed gave.

## Post-upgrade actions

After the last comparison the run makes a few requests that write, with a credential the old
version issued, to check that the credential still works for what it was made for: an old
refresh token of the connector still rotates (the new access token answers as its person), and
an upgraded scoped key that could create documents creates one that the whole organisation sees.
They run last and are labelled so because writing changes what later reads answer; nothing read
after the first of them is compared with anything. The actions' own checks look at what each
action made only.

## The seed is run against this branch too

A seed that only the last release has ever run would rot: a branch could remove or change a
route the seed uses and nothing would notice until the next release step. So the run ends by
creating the same things on this branch's own image. A pull request that removes or breaks a
create route the seed uses fails this step, until its author either fixes the route or marks
the seed step. **That is a cost of the test, and a deliberate one**: a pull request that
changes a create route the seed uses fails until the seed is updated.

A seed step may carry `removedAfter: '<version>'`, the last release that has the route or
accepts the request. It runs on the old version when that version is at or below it, and it is
skipped on this branch when it is at or below the old version. Keys made with no scopes are the
example: the last release took them, this branch answers `scopes_required`, so those steps say
`removedAfter: '0.5.0'`. When the next release is tagged, a step whose `removedAfter` is below
the new old version is dead code: delete it with the table.

## The harness is type-checked

`test:upgrade` runs `tsc -p image-tests/upgrade/tsconfig.json` before the tests, so a type error
in a harness file fails the run before any image is built or container started. (The package's
`typecheck` script does not include these files.)

## Every GET route is read, or says why not

`coverage.spec.ts` needs no Docker. Every GET route in `ROUTE_SCOPES` and `SESSION_ONLY`
(`apps/api/src/auth/scopes.ts`, the tables the server itself requires every route to be in) is
either in the read list (`reads.ts`) or in `NOT_READ` there, with a reason. A new GET route
that nobody reads back fails it, so adding one means deciding how a migration would show up in
it. The same file fails if `READS` or `NOT_READ` names a route that does not exist.

## How to add a row to the table

The table for an upgrade from version `X` is `apps/api/image-tests/upgrade/expected/from-X.ts`.
A branch whose migrations change nothing a client can see needs no file. A branch that does
change what a client sees adds one row per change:

```ts
// docs/superpowers/specs/<the spec>.md:<line>, quoted or summarised
{
  read: 'GET /api/tokens as seed-owner',           // a read from reads.ts, as its label prints
  place: 'tokens[name="writer"].scopes',            // where in the answer
  after: ['documents:read', 'documents:write'],     // the literal value after the upgrade
  source: '<the spec>.md:<line>',                   // shown in failure messages
},
```

- `read` is the method, the path as written in `reads.ts` and `as <who>`.
- `place` is a path into the JSON answer. Lists of API keys are addressed by name
  (`tokens[name="writer"]`), other lists by position (`threads[0].comments[1]`). `(status)` is
  the HTTP status: a route the upgrade removes is `place: '(status)', after: 404`.
- `after` is a literal. A field the upgrade removes is `after: ABSENT` (from `compare.ts`). A
  field it adds is a row like any other, with the value existing rows get.
- **Every row cites its source in a comment**, and the source is one of four things: the design
  spec, a changeset, a migration's own text, or the published types in `packages/api-types/src`
  (the interface clients compile against). Never the server's own code, a test, or a run's
  output: the code and the tests are what is being checked, so they cannot also say what was
  meant. Write the row from that source before you run the test. **Never
  take a row from a run's output**: the test exists to catch the run being wrong, so copying
  what it printed into the table makes it pass whatever the migration did. If a run shows a
  difference and none of the four sources says it should happen, that is a question for the
  branch, not a row to add: put the read in `NOT_READ` with the reason "undocumented change"
  and tell the branch's author. Never add it to `VOLATILE` to make it pass. The test has no mode
  that writes the table.
- When the next release is tagged, its branch deletes the old file: the stale-table rule fails
  the run until it does.

## How to run it

Docker and `openssl` must be available; the run needs no credentials and no database of your own.

```sh
pnpm --filter @primer/api run test:upgrade
```

A first run builds both images, a few minutes each; with a warm Docker cache the whole run
takes a few minutes. These variables choose what is tested; none switches a check off:

- `PRIMER_UPGRADE_FROM_REF`: the old version as a tag (for example `@primer/api@0.5.0`); the
  table is then `expected/from-0.5.0.ts`.
- `PRIMER_UPGRADE_FROM_IMAGE`: an image of the old version already built.
- `PRIMER_TEST_IMAGE`: an image of this branch already built (as for `test:image`). Leave it
  unset after changing a migration, or the run tests the image you built before.

The run's private keys are deleted as soon as they are used (the CA's key once it has signed
the provider's certificate, the provider's key once the provider answers discovery), so only the
first few seconds of a run, before the provider is ready, can leave one behind. The run does not
handle signals: an interrupted or killed run (Ctrl-C, SIGINT, SIGTERM, SIGKILL) leaves its Docker
objects and the temporary directory of public certificates behind. Docker objects are named with
the prefix `primer-upgrade-` and the run's id (`primer-upgrade-<run>-...`), and the temporary
directory with the prefix `primer-upgrade-harness-`, so an interrupted run is cleaned up by name:

```sh
docker ps -aq --filter name=primer-upgrade- | xargs docker rm -f -v
docker network ls -q --filter name=primer-upgrade- | xargs docker network rm
docker images -q 'primer-upgrade-*' | xargs docker rmi
rm -rf "${TMPDIR:-/tmp}"/primer-upgrade-harness-*   # the run's CA and certificates
```

(Another run in progress would lose its containers to the first line; clean up only when none
is running.)

The comparer has its own cases, which need no Docker:
`pnpm --filter @primer/api exec vitest run --config vitest.upgrade.config.ts image-tests/upgrade/compare.spec.ts`.

## What it does not cover

- **One release step.** It starts from the last release only. A database that skipped a
  release, or data only an older release could write, is not tested; the migration upgrade
  test (`apps/api/src/db/migrations.upgrade.test.ts`) covers rows written by SQL.
- **Unreleased migrations on `master`.** If `master` holds a migration newer than the
  branch's, the run starts from the last tag and does not see the ordering problem; the
  journal test (`apps/api/src/db/journal.test.ts`) does.
- **The real identity provider.** Sign-in goes through a stand-in (see "Sign-in"); anything
  particular to the provider production uses is not covered. In particular: the release under
  test does not check the signature of an ID token, so a fault in signature checking cannot be
  caught; and the stand-in's subjects and claims are simpler than a real provider's.
- **A connector grant made on this branch.** The consent page of this branch is a different form
  from the last release's, so the seed run against this branch skips the connector step (its
  `removedAfter`); the grant made on the last release is the one checked.
- **What the seed does not create, or the reads do not read.** A resource with no seed step,
  a column no GET route returns (`users.provisioned_as`, `oauth_access_tokens.family_id`), and the
  stream of events (it does not end; the events list is read instead) are not compared. OAuth
  grants are checked after the upgrade only, as literals (the last release has no route that lists
  them). The wording of a refusal (the message of
  a 403) is not compared either: it changed with the release, and nothing documents the change
  (a refusal's status is compared; see "Credential probes").
- **Writes that are allowed, and writes by unscoped credentials.** A write is probed only as a
  refusal, for a scoped credential, aimed at an id that does not exist. A write that a credential
  is allowed (other than the two post-upgrade actions), what a write changes in a document, and
  the writes of a key or grant with no scopes (the last release read those as unrestricted) are not
  probed. Nor is any route other than the ones named under "Credential probes": a stranger's
  access to the routes of a private document that are not listed there is not shown.
- **States the seed never makes.** An edited or a deleted comment, a renamed folder, and a
  recipient of an external share who was removed. An outside person who views an external share:
  the list of views (`GET /api/documents/:document/external-share/views`) answers an empty list on
  both versions, so it compares nothing (it is in `EMPTY_BY_DESIGN` for that reason), and damage
  to the views of a share would not show.
- **An expired key.** The last release's API cannot make a credential that has expired inside a
  run (see "Credential probes"), so none is seeded, and an expired key coming back to life is not
  covered.
- **Signature checks and the real provider's claims.** See "The real identity provider" above.
- **The published image.** It builds the old version from its tag rather than pulling the
  image that was released.
