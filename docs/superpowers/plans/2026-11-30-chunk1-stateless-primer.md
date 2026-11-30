# Chunk 1: Stateless Primer + collaboration metadata. Implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Land the first of three PRs against `0xPolygon/primer` master. It brings in everything from #162 that is not live editing (threads across versions, document events, agent identities, one publish path, collaborator tools, proxy sign-in) with every review fix, and makes the Primer API safe to run as several replicas.

**Architecture:**
- **Start:** the old stack's layer branches 01–04 (`origin/stack/04-m10e-collaborators`, about 15k lines, with no Yjs, BlockNote or `live/` code).
- **Bring forward:** each chunk-1 file to its final reviewed state in the full tip (a net diff, not commit by commit), plus #141's final patch.
- **Remove the last process-local state:** the purge timer, and the SSE wake fan-out.

**Tech Stack:** TypeScript, Hono, Drizzle + Postgres, vitest, pnpm monorepo (`apps/api`, `apps/web`, `apps/mcp`, `packages/api-types`).

**Spec:** `docs/superpowers/specs/2026-11-30-live-docs-service-design.md` (chunk 1 under "Delivery").

## Global Constraints

- **Branches:**
  - New branch `chunk1/stateless-collab` from `origin/master`; the PR goes against `master`.
  - Never force-push. Never rewrite `stack/*`, `proxy-auth` or `aidenhq-collab`.
  - Push with `git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push`.
- **Scope:** no `yjs`, `@blocknote/*`, `@hocuspocus/*` or `y-*` dependency, and no file under `apps/*/src/live/`, may enter this branch.
- **Migrations:**
  - Migrations stay `0015_threads_across_versions`, `0016_version_originals`, `0017_agent_identities`. Renumber only if master has gained a migration since.
  - Regenerate `drizzle/meta` with `pnpm --filter @primer/api db:generate`; never hand-edit it.
- **Replicas:** the API must run with **2+ replicas and a rolling update**. No correctness may depend on being the only process.
- **Tests:**
  - Run them with a hard timeout: `perl -e 'alarm shift; exec @ARGV' 900 pnpm -r test`.
  - Afterwards, `pkill -f "${WT:?}/"`, where WT is the worktree's absolute path.
- **Changeset:** one changeset per touched package, minor bump. Check it with `pnpm changeset status`.
- **Review before every push:** `codex exec review --base origin/master -m gpt-6.2-sol -c model_reasoning_effort=medium -o <scratchpad>/review.md < /dev/null`. Fix every important finding first.

## Review Focus

1. **Two API replicas, one expired-document purge.** Exactly one replica deletes each document, and none errors.
2. **An event written on replica A reaches an SSE client connected to replica B** within about 2 s, with no gaps or duplicates after a reconnect with `Last-Event-ID`.
3. **The upgrade of a prod database with existing threads.** Migration 0015 backfills `threads.document_id` and `thread_placements` for every existing thread, and the old comments still render on their version.
4. **Existing PATs and OAuth tokens after 0017.** Tokens minted before agent identities still authenticate as the same person, with the same rights.
5. **Proxy sign-in (`AUTH_MODE=proxy`) behind a spoofable header.** A request without the trusted proxy's signature or address is refused, and never treated as signed in.

---

### Task 1: Extract chunk 1 as a net diff

**Files:**
- Branch: `chunk1/stateless-collab`
- Modify: all chunk-1 files

**Interfaces:**
- Produces: the layer 01–04 feature set (threads across versions, document events, agent identities, one publish path, collaborator tools) at its **final, fully reviewed state** from `origin/stack/00-ci-any-base`, with no later features.

- [ ] **Step 1: Create the worktree and squash the layers.**
  ```bash
  git worktree add "$WT" -b chunk1/stateless-collab origin/master
  git merge --squash origin/stack/04-m10e-collaborators
  ```
  Resolve any conflicts with master, then commit (`feat: threads across versions, document events, agent identities and collaborator tools`).
- [ ] **Step 2: Bring each chunk-1 file up to its final reviewed state.**
  - List the files: `git diff --name-only origin/master...origin/stack/04-m10e-collaborators | grep -v drizzle/meta`.
  - **Files that only chunk 1 touches:** take the final version whole, with `git checkout origin/stack/00-ci-any-base -- <file>`.
  - **Shared files** (`db/schema.ts`, `lib/publish.ts`, `mcp/tools.ts`, `apps/mcp/src/tools.ts`, `apps/mcp/src/client.ts`, `routes/documents.ts`, `packages/api-types/src/index.ts`, `apps/web/src/routes/document.tsx`, the `plugins/primer` skill docs): review `git diff HEAD origin/stack/00-ci-any-base -- <file>` and take only the hunks that change chunk-1 code. Leave out live, records, widgets, suggestions, pages, branches, decisions and tasks.
  - **Known fixes that must be present:**
    - carried replies (`4cdad7f`);
    - SSE credential rechecks (`31d7386`, `e59dc25`).

    Confirm each with `git show <sha>` against the tree.
- [ ] **Step 3: Check the scope.**
  - `git diff --name-only origin/master | grep -E "src/live/|records/|widgets/|page/"` prints nothing.
  - `grep -E '"(yjs|y-|@y/|@blocknote|@hocuspocus)' apps/*/package.json` prints nothing.
- [ ] **Step 4: Run the suites.** `pnpm typecheck && pnpm test` (with the timeout). Expected: all pass.
- [ ] **Step 5: Commit.**
  ```bash
  git commit -m "fix: final reviewed state of threads, events, identities and collaborators"
  ```

### Task 2: Proxy sign-in (#141)

AidenHQ's self-hosted Primer depends on this, so it stays in chunk 1.

**Files:**
- Modify: the 18 files in `git diff c161d06^1 c161d06` (#141's final patch), excluding `apps/*/src/live/` and the `/collab` upgrade path

- [ ] **Step 1: Apply #141's patch.** Run `git diff c161d06^1 c161d06 -- . ':!apps/*/src/live' | git apply --3way`. Resolve the result, keeping #141's signed-token tests.
- [ ] **Step 2: Add the spoofing test.** In `apps/api/src/auth/proxy.test.ts`, add `it('refuses identity headers from an untrusted peer')`: a request with the identity header from a non-configured peer gets `401` (Review Focus 5).
- [ ] **Step 3: Run the auth tests.** `pnpm --filter @primer/api test -- auth`. Expected: PASS.
- [ ] **Step 4: Commit.**
  ```bash
  git commit -m "feat(auth): proxy sign-in mode"
  ```

### Task 3: Expired-document purge under a Postgres advisory lock

**Files:**
- Modify: `apps/api/src/jobs/purge.ts`
- Test: `apps/api/src/jobs/purge.test.ts`

**Interfaces:**
- Produces: `startPurgeInterval({ storage, intervalMs })`, with its signature unchanged. Each tick runs only while holding `pg_try_advisory_lock(PURGE_LOCK_KEY)`, where `export const PURGE_LOCK_KEY = 7_412_001` (an arbitrary fixed bigint).

- [ ] **Step 1: Write the failing test.** `it('runs one purge when two instances tick at once')`.
  - Start two `startPurgeInterval` instances against the test DB with one expired document.
  - Tick both at once.
  - Assert that the document is purged once, that its storage delete is called once, and that neither tick throws.
- [ ] **Step 2: Run it and watch it fail.** `pnpm --filter @primer/api test -- purge`. Expected: FAIL (delete called twice, or an error).
- [ ] **Step 3: Implement the lock at the shared entry point.**
  - Lock `purgeExpiredDocuments`, the entry point the timer and `purge-cli.ts` share, on a reserved session.
  - If `pg_try_advisory_lock` returns false, return without purging.
  - Release the lock in `finally`.
  - Extend the existing purge tests rather than adding a new file.
- [ ] **Step 4: Run it and watch it pass.** Same command. Expected: PASS.
- [ ] **Step 5: Commit.**
  ```bash
  git commit -m "fix(api): purge runs under an advisory lock so any number of replicas is safe"
  ```

### Task 4: Event wakes across replicas

**Files:**
- Modify: `apps/api/src/lib/events.ts` (the wakes section: `subscribeDocWakes`, `subscribeOwnerWakes`, `notifyEventsCommitted`)
- Modify: `apps/api/src/index.ts` (start and stop)
- Test: `apps/api/src/lib/events.crossProcess.test.ts`

**Interfaces:**
- Consumes: `latestEventId(): Promise<number>`, `notifyEventsCommitted(touched: Touched)`.
- Produces: `startEventWakePoller({ intervalMs = 1000, jitterMs = 250 }): () => void`.
  - Each tick reads the distinct document and owner ids of events with `id > lastSeen`.
  - It advances `lastSeen` to the highest id it read. `insertEventsLocked` already serializes id allocation through commit, so `id > lastSeen` misses nothing. Do not wait for a higher id, which would strand the last event.
  - Each replica runs exactly one poller (one query per replica per tick), not one per stream. Streams keep their own `id > cursor` replay.
  - It calls the local `notifyEventsCommitted` for them.
  - Streams still read events from Postgres, so the poller only wakes them up.

- [ ] **Step 1: Write the failing test.** `it('wakes a stream when another process commits an event')`.
  - Subscribe with `subscribeDocWakes(docId, wake)`.
  - Insert an event row directly through SQL, bypassing `transactionWithEvents`, to simulate another replica.
  - Start the poller with `intervalMs: 50`.
  - Assert that `wake` is called within 500 ms.
- [ ] **Step 2a: Write the lone-event test.** `it('delivers a lone remote event with no later event behind it')`.
- [ ] **Step 2: Write the resume test.** `it('a reconnect with Last-Event-ID gets each event exactly once')`, over the SSE route, with two events written while disconnected (Review Focus 2).
- [ ] **Step 3: Run them and watch them fail.** `pnpm --filter @primer/api test -- events.crossProcess`. Expected: the first fails.
- [ ] **Step 4: Implement `startEventWakePoller`.** Start it in `index.ts` next to the purge, and stop it on shutdown.
- [ ] **Step 5: Run them and watch them pass.** Same command, plus the existing `events` tests. Expected: PASS.
- [ ] **Step 6: Commit.**
  ```bash
  git commit -m "feat(api): wake event streams across replicas by polling the event cursor"
  ```

### Task 5: Upgrade-path checks

**Files:**
- Test: extend the existing migration backfill tests (or `apps/api/src/db/migrations.upgrade.test.ts` if none exist)

**Interfaces:**
- Consumes: the migration runner the existing DB tests use.

- [ ] **Step 1: Write the upgrade test.** Migrate a database to master's last migration, seed one document with two versions, a thread with a reply, and a PAT. Then migrate to head and assert:
  - every thread has `document_id`, plus a placement on its original version (Review Focus 3);
  - the PAT authenticates as the same user, with `kind = 'person'` (Review Focus 4). The intentional revocation of `service-claude` tokens is asserted separately, as expected behaviour.
- [ ] **Step 2: Run it.** `pnpm --filter @primer/api test -- migrations.upgrade`. Expected: PASS. If it fails, fix the migration, not the test.
- [ ] **Step 3: Commit.**
  ```bash
  git commit -m "test(api): upgrade path for threads and tokens"
  ```

### Task 6: Docs, changeset, review, PR

**Files:**
- Modify: `docs/self-host.md`, the "Deploying" or "Scaling" section. Replace any "run a single app process" line with: "Primer's API is stateless: run as many replicas as you like, with rolling updates. Postgres and object storage hold all state."
- Create: `.changeset/chunk1-stateless-collab.md`
- Add: `docs/superpowers/specs/2026-11-30-live-docs-service-design.md` and this plan. Commit them in this PR, so the design lives in the repo.

- [ ] **Step 1: Check for leftover single-process wording.** `grep -rn -i "single app\|one replica\|Recreate\|exactly one" docs apps/api/src` prints nothing about the API process.
- [ ] **Step 2: Add the changeset.** `pnpm changeset status` lists the touched packages as minor.
- [ ] **Step 3: Run the full suite.** `pnpm typecheck && pnpm test` (with the timeout). Expected: all pass.
- [ ] **Step 4: Run the local Codex review** (command in Global Constraints). Fix every important finding, then rerun at `low` effort on the new commits only.
- [ ] **Step 5: Push and open the PR.**
  - Title: `feat: agent identities, threads across versions, collaborator tools; stateless API`.
  - The body includes:
    - the link to the spec;
    - the list of shared-file hunks left for chunks 2 and 3;
    - "deploy: roll this release out with Recreate (prod already does): master's writers don't set `threads.document_id` and don't take the event-ordering lock, so old and new pods must not overlap. From the next release on, replicas 2 with RollingUpdate is safe. The dry-dock change is a follow-up for the Primer maintainers".
  - Mark it ready only when the content is final.
