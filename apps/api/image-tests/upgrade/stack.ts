import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { Provider } from './client.ts';

import { providerGet } from './client.ts';
import { PEOPLE } from './idp.ts';

/**
 * The containers of one upgrade run: a network, Postgres, a storage emulator,
 * the stand-in identity provider (idp.ts), and Primer, first as the old
 * version and then as the new one on the same database. Every name carries the
 * prefix `primer-upgrade-` and this run's id, so parallel runs cannot meet.
 * Primer and the provider publish a port each, an ephemeral one on 127.0.0.1;
 * Postgres and the emulator are reached by name on the run's network.
 * teardown() removes exactly what this run created, and the run's temporary
 * directory (the CA and the provider's certificate) by its path. It runs when
 * the suite ends. The run's private keys do not wait for it: ca.key is deleted
 * as soon as it has signed the provider's certificate, and server.key as soon
 * as the provider answers discovery, so an interrupted run can leave a key
 * behind only in the first few seconds before the provider is ready.
 *
 * Every Primer container runs as production does: NODE_ENV=production and
 * AUTH_MODE=okta, signing people in through the provider. Its issuer is
 * https://primer-upgrade-<run>-idp:8443, the provider's name on the network;
 * Primer trusts the run's CA through NODE_EXTRA_CA_CERTS and nothing else is
 * changed about TLS. Every Primer container also gets the same environment and
 * the same host port, so AUTH_BASE_URL, and with it the callback the provider
 * sends people back to, is one origin for the whole run.
 */

export const repoRoot = resolve(import.meta.dirname, '../../../..');

const TAG_PREFIX = '@primer/api@';
const BUCKET = 'primer-ci';
const CLIENT_ID = 'primer-upgrade';
/** Where the run's CA is mounted in every Primer container. */
const CA_IN_CONTAINER = '/etc/primer-upgrade/ca.pem';

const docker = (args: string[], input?: Buffer) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

const git = (args: string[]) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' }).trim();

function tail(text: unknown, lines = 30): string {
  return String(text ?? '').trim().split('\n').slice(-lines).join('\n');
}

export interface OldVersion {
  ref: string;
  /** The version a table file is named for: `expected/from-<version>.ts`. */
  version: string;
  how: string;
}

/**
 * The last release before this commit: the highest `@primer/api@*` tag
 * merged into HEAD that is not a pre-release and is not HEAD itself (a
 * release build runs on its own tag). PRIMER_UPGRADE_FROM_REF names another.
 */
export function resolveOldVersion(): OldVersion {
  const override = process.env.PRIMER_UPGRADE_FROM_REF;
  if (override) {
    return { ref: override, version: override.replace(TAG_PREFIX, ''), how: 'PRIMER_UPGRADE_FROM_REF' };
  }
  const head = git(['rev-parse', 'HEAD']);
  const tags = git(['tag', '--merged', 'HEAD', '--list', `${TAG_PREFIX}*`, '--sort=-v:refname'])
    .split('\n')
    .filter((t) => t !== '' && !t.slice(TAG_PREFIX.length).includes('-'));
  for (const tag of tags) {
    if (git(['rev-parse', `${tag}^{commit}`]) === head) continue;
    return { ref: tag, version: tag.slice(TAG_PREFIX.length), how: 'the highest release tag merged into HEAD' };
  }
  throw new Error(`no ${TAG_PREFIX}* release tag is merged into HEAD; fetch tags, or set PRIMER_UPGRADE_FROM_REF`);
}

export interface Stack {
  readonly run: string;
  /** Builds the image of a git ref from `git archive`, so the working tree plays no part. */
  buildFromRef(role: 'old', ref: string): string;
  buildFromWorkingTree(role: 'new'): string;
  /** Starts Postgres, the storage emulator and the identity provider. */
  startServices(setupImage: string): Promise<void>;
  /** The identity provider, once startServices has run. */
  readonly provider: Provider;
  /** An empty database next to the run's own, for a start the old version never touched. */
  createDatabase(database: string): void;
  /**
   * Starts Primer on a database (the run's own by default) and returns its
   * base URL once `GET /api/ready` answers 200.
   */
  startPrimer(role: 'old' | 'new' | 'fresh', image: string, database?: string): Promise<string>;
  stopPrimer(role: 'old' | 'new' | 'fresh'): void;
  teardown(): void;
}

export function createStack(log: (line: string) => void): Stack {
  const run = randomBytes(3).toString('hex');
  const name = (what: string) => `primer-upgrade-${run}-${what}`;
  const network = name('net');
  const db = name('db');
  const storage = name('storage');
  const idp = name('idp');
  const issuer = `https://${idp}:8443`;
  const clientSecret = randomBytes(24).toString('base64url');
  const containers: string[] = [];
  const images: string[] = [];
  let networkCreated = false;
  let tempDir: string | undefined;
  let provider: Provider | undefined;
  /** The one host port every Primer container of the run publishes, and so its AUTH_BASE_URL. */
  let primerPort: number | undefined;

  function build(image: string, args: string[], input?: Buffer): string {
    // -f is read inside the context: the tar for a ref, the repository for the working tree.
    const started = performance.now();
    try {
      docker(['build', '-t', image, ...args], input);
    } catch (err) {
      throw new Error(`building ${image} failed:\n${tail((err as { stderr?: string }).stderr)}`);
    }
    images.push(image);
    log(`built ${image} in ${Math.round((performance.now() - started) / 1000)} s`);
    return image;
  }

  function removeContainer(container: string): void {
    try {
      docker(['rm', '-f', '-v', container]);
      log(`removed container ${container}`);
    } catch {
      // never started, or already gone
    }
    const i = containers.indexOf(container);
    if (i >= 0) containers.splice(i, 1);
  }

  /**
   * A CA made for this run, and a certificate it signs for the issuer's host
   * name, with the host's openssl. The files live in a directory of the run's
   * own, removed by its path in teardown().
   */
  function makeCertificates(): string {
    try {
      execFileSync('openssl', ['version'], { stdio: 'pipe' });
    } catch {
      throw new Error('openssl is missing: the run makes its CA and the identity provider\'s certificate with the openssl command');
    }
    // Not `primer-upgrade-`: that prefix is also the migration unit test's, and the
    // cleanup by prefix in docs/development/upgrade-test.md must not reach its directories.
    const dir = mkdtempSync(join(tmpdir(), 'primer-upgrade-harness-'));
    tempDir = dir;
    const config = join(dir, 'x509.cnf');
    writeFileSync(
      config,
      [
        '[req]',
        'distinguished_name = dn',
        '[dn]',
        '[v3_ca]',
        'basicConstraints = critical, CA:TRUE',
        'keyUsage = critical, keyCertSign, cRLSign',
        'subjectKeyIdentifier = hash',
        '[v3_server]',
        'basicConstraints = critical, CA:FALSE',
        'keyUsage = critical, digitalSignature, keyEncipherment',
        'extendedKeyUsage = serverAuth',
        `subjectAltName = DNS:${idp}`,
        'subjectKeyIdentifier = hash',
        'authorityKeyIdentifier = keyid, issuer',
        '',
      ].join('\n'),
    );
    const openssl = (args: string[]) => {
      try {
        execFileSync('openssl', args, { stdio: 'pipe' });
      } catch (err) {
        throw new Error(`openssl ${args[0]} failed: ${tail((err as { stderr?: string }).stderr, 5)}`);
      }
    };
    const at = (f: string) => join(dir, f);
    openssl(['req', '-x509', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2', '-subj', `/CN=primer-upgrade-${run}-ca`,
      '-config', config, '-extensions', 'v3_ca', '-keyout', at('ca.key'), '-out', at('ca.pem')]);
    openssl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-subj', `/CN=${idp}`, '-config', config,
      '-keyout', at('server.key'), '-out', at('server.csr')]);
    openssl(['x509', '-req', '-sha256', '-days', '2', '-set_serial', '2', '-in', at('server.csr'), '-CA', at('ca.pem'),
      '-CAkey', at('ca.key'), '-extfile', config, '-extensions', 'v3_server', '-out', at('server.pem')]);
    // The CA has nothing left to sign: its key goes now, so no later step can leak it.
    rmSync(at('ca.key'), { force: true });
    // Readable by the containers' own users; the directory itself stays private to this user.
    for (const f of ['ca.pem', 'server.pem', 'server.key']) chmodSync(at(f), 0o644);
    log(`made the run's CA and a certificate for ${idp} in ${dir}`);
    return dir;
  }

  /** The Node image Primer is built on, as apps/api/Dockerfile pins it. */
  function nodeImage(): string {
    const arg = /^ARG NODE_IMAGE=(\S+)$/m.exec(readFileSync(join(repoRoot, 'apps/api/Dockerfile'), 'utf8'));
    if (!arg) throw new Error('apps/api/Dockerfile has no ARG NODE_IMAGE line');
    return arg[1];
  }

  async function startProvider(certs: string): Promise<void> {
    const dockerfile = `FROM ${nodeImage()}\nUSER node\nWORKDIR /idp\nEXPOSE 8443\nCMD ["node", "/idp/idp.ts"]\n`;
    build(idp, ['-'], Buffer.from(dockerfile));
    containers.push(idp);
    docker([
      'run', '-d', '--name', idp, '--network', network, '-p', '127.0.0.1::8443',
      '-v', `${join(import.meta.dirname, 'idp.ts')}:/idp/idp.ts:ro`,
      '-v', `${join(certs, 'server.pem')}:/idp/tls/server.pem:ro`,
      '-v', `${join(certs, 'server.key')}:/idp/tls/server.key:ro`,
      '-e', `IDP_ISSUER=${issuer}`,
      '-e', `IDP_CLIENT_ID=${CLIENT_ID}`,
      '-e', `IDP_CLIENT_SECRET=${clientSecret}`,
      '-e', `IDP_REDIRECT_URI=http://127.0.0.1:${primerPort}/auth/callback`,
      idp,
    ]);
    log(`started container ${idp}`);
    const started: Provider = {
      issuer,
      hostPort: docker(['port', idp, '8443/tcp']).trim().split('\n')[0],
      ca: readFileSync(join(certs, 'ca.pem')),
    };
    // Over TLS with the run's CA and the issuer's name, as Primer will reach it.
    const discovery = new URL(`${issuer}/.well-known/openid-configuration`);
    for (let i = 0; ; i++) {
      try {
        if ((await providerGet(started, discovery)).status === 200) break;
      } catch (err) {
        if (i > 60) throw new Error(`the identity provider in ${idp} did not answer discovery: ${(err as Error).message}\n${tail(docker(['logs', idp]))}`);
      }
      if (docker(['inspect', '-f', '{{.State.Running}}', idp]).trim() !== 'true') {
        throw new Error(`${idp} exited:\n${tail(docker(['logs', idp]))}`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    // The provider reads its key once, in serve(), before it listens, so an answer to
    // discovery proves the read is done; nothing needs the key after that.
    rmSync(join(certs, 'server.key'), { force: true });
    provider = started;
    log(`identity provider ${issuer} answers discovery on ${started.hostPort}`);
  }

  /** Removes what this run created. Safe to call twice. */
  function teardown(): void {
    for (const container of [...containers].reverse()) removeContainer(container);
    if (networkCreated) {
      try {
        docker(['network', 'rm', network]);
        log(`removed network ${network}`);
      } catch {
        // already gone
      }
      networkCreated = false;
    }
    for (const image of images.splice(0)) {
      try {
        docker(['rmi', image]);
        log(`removed image ${image}`);
      } catch {
        // in use or gone
      }
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      log(`removed ${tempDir}`);
      tempDir = undefined;
    }
  }

  return {
    run,

    get provider() {
      if (!provider) throw new Error('the identity provider has not been started');
      return provider;
    },

    buildFromRef(role, ref) {
      const image = `primer-upgrade-${run}:${role}`;
      log(`building ${image} from ${ref}`);
      const archive = execFileSync('git', ['-C', repoRoot, 'archive', ref], { maxBuffer: 1024 * 1024 * 1024 });
      return build(image, ['-f', 'apps/api/Dockerfile', '-'], archive);
    },

    buildFromWorkingTree(role) {
      const image = `primer-upgrade-${run}:${role}`;
      log(`building ${image} from the working tree`);
      return build(image, ['-f', join(repoRoot, 'apps/api/Dockerfile'), repoRoot]);
    },

    async startServices(setupImage) {
      primerPort = await freeLocalPort();
      const certs = makeCertificates();
      docker(['network', 'create', network]);
      networkCreated = true;
      log(`created network ${network}`);

      containers.push(db);
      docker([
        'run', '-d', '--name', db, '--network', network,
        '-e', 'POSTGRES_USER=primer', '-e', 'POSTGRES_PASSWORD=primer', '-e', 'POSTGRES_DB=primer',
        'postgres:17.9',
      ]);
      log(`started container ${db}`);

      containers.push(storage);
      // In memory: it must stay up from the seed to the last read, or version content is lost.
      docker(['run', '-d', '--name', storage, '--network', network, 'fsouza/fake-gcs-server:1.52.2', '-scheme', 'http', '-backend', 'memory']);
      log(`started container ${storage}`);

      for (let i = 0; ; i++) {
        try {
          // Over TCP: while it initialises, the server listens only on its socket.
          docker(['exec', db, 'pg_isready', '-h', '127.0.0.1', '-U', 'primer', '-d', 'primer']);
          break;
        } catch (err) {
          if (i > 60) throw new Error(`Postgres in ${db} did not become ready: ${tail((err as { stderr?: string }).stderr, 5)}`);
          execFileSync('sleep', ['1']);
        }
      }

      // The emulator publishes no port, so the bucket is made from a container on the network.
      const bucket = name('bucket');
      containers.push(bucket);
      const script =
        `(async () => { for (let i = 0; i < 60; i++) { try { const r = await fetch('http://${storage}:4443/storage/v1/b?project=${BUCKET}', ` +
        `{ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: '${BUCKET}' }) }); ` +
        `if (r.ok || r.status === 409) process.exit(0); } catch {} await new Promise((r) => setTimeout(r, 1000)); } process.exit(1); })()`;
      try {
        docker(['run', '--rm', '--name', bucket, '--network', network, '--entrypoint', 'node', setupImage, '-e', script]);
      } catch (err) {
        throw new Error(`creating the bucket in ${storage} failed: ${tail((err as { stderr?: string }).stderr, 5)}`);
      } finally {
        removeContainer(bucket);
      }

      await startProvider(certs);
    },

    createDatabase(database) {
      if (!/^[a-z_]+$/.test(database)) throw new Error(`not a database name: ${database}`);
      docker(['exec', db, 'psql', '-h', '127.0.0.1', '-U', 'primer', '-d', 'primer', '-c', `CREATE DATABASE ${database}`]);
      log(`created database ${database} in ${db}`);
    },

    async startPrimer(role, image, database = 'primer') {
      if (!tempDir || primerPort === undefined) throw new Error('startServices has not run');
      const container = name(role);
      containers.push(container);
      const started = performance.now();
      const base = `http://127.0.0.1:${primerPort}`;
      docker([
        'run', '-d', '--name', container, '--network', network, '-p', `127.0.0.1:${primerPort}:3000`,
        '-v', `${join(tempDir, 'ca.pem')}:${CA_IN_CONTAINER}:ro`,
        // As production runs it: real sign-in through the identity provider.
        '-e', 'NODE_ENV=production',
        '-e', 'AUTH_MODE=okta',
        '-e', `OKTA_ISSUER=${issuer}`,
        '-e', `OKTA_CLIENT_ID=${CLIENT_ID}`,
        '-e', `OKTA_CLIENT_SECRET=${clientSecret}`,
        '-e', `NODE_EXTRA_CA_CERTS=${CA_IN_CONTAINER}`,
        '-e', `AUTH_BASE_URL=${base}`,
        // Production serves https, so its cookies are Secure; this origin is
        // http://127.0.0.1, so the flag is asked for by name.
        '-e', 'COOKIE_SECURE=true',
        // The same on every version: the first person of the provider's table is the admin.
        '-e', `ADMIN_EMAILS=${PEOPLE['seed-owner'].email}`,
        '-e', `DATABASE_URL=postgres://primer:primer@${db}:5432/${database}`,
        '-e', 'STORAGE_BACKEND=gcs',
        '-e', `GCS_BUCKET=${BUCKET}`,
        '-e', `STORAGE_EMULATOR_HOST=http://${storage}:4443`,
        '-e', 'LOG_LEVEL=info',
        image,
      ]);
      log(`started container ${container} from ${image}`);
      if (role !== 'fresh') {
        // The two versions whose answers are compared, as Docker reports them started.
        const env = new Map(
          (JSON.parse(docker(['inspect', '-f', '{{json .Config.Env}}', container])) as string[]).map((e) => {
            const eq = e.indexOf('=');
            return [e.slice(0, eq), e.slice(eq + 1)] as const;
          }),
        );
        log(`${container} env NODE_ENV=${env.get('NODE_ENV') ?? '(unset)'} AUTH_MODE=${env.get('AUTH_MODE') ?? '(unset)'}`);
      }
      for (;;) {
        try {
          const res = await fetch(new URL('/api/ready', base), { signal: AbortSignal.timeout(5_000) });
          if (res.status === 200) break;
        } catch {
          // not listening yet
        }
        // The start command runs the migrations first; a failed one stops the container.
        if (docker(['inspect', '-f', '{{.State.Running}}', container]).trim() !== 'true') {
          throw new Error(`${container} (${image}) exited before it was ready:\n${tail(docker(['logs', container]))}`);
        }
        if (performance.now() - started > 300_000) {
          throw new Error(`${container} (${image}) was not ready after 300 s:\n${tail(docker(['logs', container]))}`);
        }
        await new Promise((r) => setTimeout(r, 1_000));
      }
      log(`${container} ready at ${base} after ${Math.round((performance.now() - started) / 1000)} s`);
      return base;
    },

    stopPrimer(role) {
      const container = name(role);
      docker(['stop', '-t', '10', container]);
      removeContainer(container);
    },

    teardown,
  };
}

/**
 * A free port on 127.0.0.1, chosen by the system, for Primer to publish.
 * Chosen before the first Primer container starts because AUTH_BASE_URL must
 * name it, and kept for the run: the old and the new version answer on the
 * same origin, so a session cookie from one is sent to the other as a browser
 * would send it.
 */
function freeLocalPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') resolvePort(address.port);
        else reject(new Error('no port was given'));
      });
    });
  });
}
