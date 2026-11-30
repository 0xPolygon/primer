// @ts-check
// Runs y/hub, unmodified from npm, with Primer's auth plugin. Configured by
// environment only (see README.md). YHUB_ROLE picks the processes: `all`
// (server and worker in one process: dev and small self-hosts), `server` or
// `worker` (scaled separately in production).

import { createApiEndpoint, createYHub } from '@y/hub';
import { S3PersistenceV1 } from '@y/hub/plugins/s3';
import { createPrimerAuth } from './plugin.js';

const env = process.env;

/** @param {string} name */
function required(name) {
  const value = env[name];
  if (!value) throw new Error(`${name} must be set`);
  return value;
}

const role = env.YHUB_ROLE ?? 'all';
if (!['all', 'server', 'worker'].includes(role)) throw new Error(`YHUB_ROLE must be all, server or worker; got ${role}`);

const org = env.HUB_ORG || 'primer';

// recheckAuth has no built-in REST route. Primer calls this one after every
// ACL change (hub-client.ts recheckAccess); only its internal identity holds
// the endpoint grant ('*': 'crud'), browsers hold none.
const recheckAuth = createApiEndpoint('recheckAuth', {
  post: {
    handler: async (req) => {
      await req.yhub.recheckAuth(/** @type {any} */ (req.docRef));
    },
  },
});

const bucket = env.S3_YHUB_BUCKET;

const hub = await createYHub({
  redis: {
    url: required('REDIS'),
    prefix: env.REDIS_PREFIX || 'yhub',
  },
  postgres: required('POSTGRES'),
  postgresOptions: { connection: { statement_timeout: 30_000 } },
  // Without a bucket, document blobs stay inline in Postgres: fine for dev
  // and small self-hosts. Production points this at GCS's S3 interface.
  persistence: bucket
    ? [
        new S3PersistenceV1({
          bucket,
          endPoint: required('S3_ENDPOINT'),
          port: Number(required('S3_PORT')),
          useSSL: required('S3_SSL') === 'true',
          accessKey: required('S3_ACCESS_KEY'),
          secretKey: required('S3_SECRET_KEY'),
        }),
      ]
    : [],
  auth: createPrimerAuth({
    primerUrl: required('PRIMER_INTERNAL_URL'),
    secret: required('PRIMER_INTERNAL_SECRET'),
    org,
    identityHeader: env.PROXY_AUTH_HEADER || undefined,
  }),
  server: role === 'worker' ? null : { port: Number(env.PORT || 4400), api: [recheckAuth] },
  worker: role === 'server' ? null : { taskConcurrency: Number(env.WORKER_TASK_CONCURRENCY || 5) },
});

const drainMs = Number(env.SHUTDOWN_DRAIN_MS || 15_000);
const destroy = () => hub.destroy({ drainMs });
process.once('SIGTERM', destroy);
process.once('SIGINT', destroy);
