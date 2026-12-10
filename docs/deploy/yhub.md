# y/hub on dry-dock (sketch)

Values sketch for the Primer maintainers' dry-dock PR. Not applied from this repo.

- **Image:** built from `packages/yhub-auth/Dockerfile` (y/hub 0.11.0 unmodified + Primer's
  auth plugin).
- **Deployments:**
  - `yhub-server`: `YHUB_ROLE=server`, 2+ replicas, port 4400, `terminationGracePeriodSeconds: 30`.
    Readiness: TCP on 4400.
  - `yhub-worker`: `YHUB_ROLE=worker`, 1-2 replicas, no service.
  - An init Job (or the first start) runs `node node_modules/@y/hub/bin/init-db.js` before a
    release that adds tables.
- **Env (both):** `REDIS` (HA Redis 7, AOF on, `noeviction`, alert on stream lag),
  `REDIS_PREFIX=yhub`, `POSTGRES` (Cloud SQL, database `yhub`), `PRIMER_INTERNAL_URL`
  (the API's cluster service), `PRIMER_INTERNAL_SECRET` (Secret Manager, shared with the API),
  `HUB_ORG=primer`, `S3_YHUB_BUCKET` + `S3_ENDPOINT=storage.googleapis.com`, `S3_PORT=443`,
  `S3_SSL=true`, `S3_ACCESS_KEY`/`S3_SECRET_KEY` (GCS HMAC keys).
- **API env:** `YHUB_URL` (the yhub-server cluster service), `PRIMER_INTERNAL_SECRET`.
- **Ingress:** `/hub/*` on Primer's host to `yhub-server`, prefix stripped, Host kept,
  WebSocket enabled, only the routes listed in `docs/self-host.md`, `x-primer-*` headers
  stripped. Idle timeout above 120 s.
- **Resources:** set `computePool` limits later from the load gate (spec: 200 editors, 100 docs,
  20 agents).
