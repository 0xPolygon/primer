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
   this branch's image from the working tree, and starts Postgres and a storage emulator on a
   network of its own.
4. It starts the old image with mock sign-in (`NODE_ENV=development`, `AUTH_MODE=mock`) and,
   through that version's HTTP API only, creates a fixed set of things as `mock-user-1` and
   `mock-user-2` (`image-tests/upgrade/seed.ts`): API keys with and without scopes, and a
   document with a version, a thread with a reply, and a collaborator.
5. It answers a fixed list of GET requests (`image-tests/upgrade/reads.ts`) three times on the
   old version. The first answers are thrown away, because some reads write (opening a
   document records a view). The other two must be equal, apart from the fields in
   `VOLATILE`, which change because time passes or a key was used; each entry says why. If
   they are not equal, the run stops with "the reads are not stable" before the upgrade.
6. It stops the old version and starts this branch's image on the same database. The image's
   start command runs the migrations, exactly as a deploy does; nothing in the test runs SQL.
7. It answers the same reads again. The differences between the last old answers and the new
   ones must equal the table: a difference that no row lists fails the run, and so does a row
   whose difference did not happen. Lists of scopes are compared as sets; everything else
   exactly. Each old API key must still answer `GET /api/me` as its owner, before and after.

Every Docker object is named `primer-upgrade-<run id>-…` and removed at the end, also when
the run fails. Only Primer publishes a port, an ephemeral one on `127.0.0.1`. The test holds
no database client: it sees the data only through the API.

## How to add a row to the table

The table for an upgrade from version `X` is `apps/api/image-tests/upgrade/expected/from-X.ts`.
A branch whose migrations change nothing a client can see needs no file. A branch that does
change what a client sees adds one row per change:

```ts
// docs/superpowers/specs/<the spec>.md:<line>, quoted or summarised
{
  read: 'GET /api/tokens as mock-user-1',          // a read from reads.ts, as its label prints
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
- **Every row cites its source in a comment**: the design spec, the changeset, or the
  migration's own comment. Write the row from that source before you run the test. **Never
  take a row from a run's output**: the test exists to catch the run being wrong, so copying
  what it printed into the table makes it pass whatever the migration did. If a run shows a
  difference and no document says it should happen, that is a question for the branch, not a
  row to add. The test has no mode that writes the table.
- When the next release is tagged, its branch deletes the old file: the stale-table rule fails
  the run until it does.

## How to run it

Docker must be running; the run needs no credentials and no database of your own.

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

The comparer has its own cases, which need no Docker:
`pnpm --filter @primer/api exec vitest run --config vitest.upgrade.config.ts image-tests/upgrade/compare.spec.ts`.

## What it does not cover

- **One release step.** It starts from the last release only. A database that skipped a
  release, or data only an older release could write, is not tested; the migration upgrade
  test (`apps/api/src/db/migrations.upgrade.test.ts`) covers rows written by SQL.
- **Unreleased migrations on `master`.** If `master` holds a migration newer than the
  branch's, the run starts from the last tag and does not see the ordering problem; the
  journal test (`apps/api/src/db/journal.test.ts`) does.
- **Real sign-in.** People are the two mock personas; no session row is written and no person
  is created by a sign-in. Production runs with `NODE_ENV=production` and real sign-in.
- **What the seed does not create, or the reads do not read.** A resource with no seed step,
  a column no GET route returns, and OAuth grants (the last release has no route that lists
  them) are not compared.
- **The published image.** It builds the old version from its tag rather than pulling the
  image that was released.
