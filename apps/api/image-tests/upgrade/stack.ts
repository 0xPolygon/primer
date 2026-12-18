import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';

/**
 * The containers of one upgrade run: a network, Postgres, a storage emulator,
 * and Primer, first as the old version and then as the new one on the same
 * database. Every name carries the prefix `primer-upgrade-` and this run's id,
 * so parallel runs cannot meet. Only Primer publishes a port, an ephemeral one
 * on 127.0.0.1; Postgres and the emulator are reached by name on the run's
 * network. teardown() removes exactly what this run created.
 */

export const repoRoot = resolve(import.meta.dirname, '../../../..');

const TAG_PREFIX = '@primer/api@';
const BUCKET = 'primer-ci';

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
  startServices(setupImage: string): void;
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
  const containers: string[] = [];
  const images: string[] = [];
  let networkCreated = false;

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

  return {
    run,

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

    startServices(setupImage) {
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
    },

    createDatabase(database) {
      if (!/^[a-z_]+$/.test(database)) throw new Error(`not a database name: ${database}`);
      docker(['exec', db, 'psql', '-h', '127.0.0.1', '-U', 'primer', '-d', 'primer', '-c', `CREATE DATABASE ${database}`]);
      log(`created database ${database} in ${db}`);
    },

    async startPrimer(role, image, database = 'primer') {
      const container = name(role);
      containers.push(container);
      const started = performance.now();
      docker([
        'run', '-d', '--name', container, '--network', network, '-p', '127.0.0.1::3000',
        // Mock sign-in, which a release image refuses under its own NODE_ENV=production.
        '-e', 'NODE_ENV=development',
        '-e', 'AUTH_MODE=mock',
        // The same on both versions: mock-user-1 is the admin.
        '-e', 'ADMIN_EMAILS=mock@polygon.technology',
        '-e', `DATABASE_URL=postgres://primer:primer@${db}:5432/${database}`,
        '-e', 'STORAGE_BACKEND=gcs',
        '-e', `GCS_BUCKET=${BUCKET}`,
        '-e', `STORAGE_EMULATOR_HOST=http://${storage}:4443`,
        '-e', 'AUTH_BASE_URL=http://localhost:3000',
        '-e', 'LOG_LEVEL=info',
        image,
      ]);
      log(`started container ${container} from ${image}`);
      const hostPort = docker(['port', container, '3000/tcp']).trim().split('\n')[0];
      const base = `http://${hostPort}`;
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

    teardown() {
      for (const container of [...containers].reverse()) removeContainer(container);
      if (networkCreated) {
        try {
          docker(['network', 'rm', network]);
          log(`removed network ${network}`);
        } catch {
          // already gone
        }
      }
      for (const image of images) {
        try {
          docker(['rmi', image]);
          log(`removed image ${image}`);
        } catch {
          // in use or gone
        }
      }
    },
  };
}
