import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// The migration journal's own consistency, with no database. Drizzle's migrator
// applies an entry only when its "when" is newer than the newest migration
// already applied, and it reports "Migrations applied." either way. A migration
// whose "when" is older is therefore skipped silently, with exit 0: that is how
// a rebased cutover would have been skipped in production. Nothing else in the
// suite notices, because a fresh test database applies every entry in order.
import { describe, it, expect } from 'vitest';

const drizzleDir = resolve(import.meta.dirname, '../../drizzle');
const metaDir = join(drizzleDir, 'meta');

type Entry = { idx: number; tag: string; when: number };
type Snapshot = { id: string; prevId: string };

const entries: Entry[] = JSON.parse(readFileSync(join(metaDir, '_journal.json'), 'utf8')).entries;
const pad = (idx: number) => String(idx).padStart(4, '0');

describe('migration journal', () => {
  it('numbers its entries uniquely and contiguously from 0', () => {
    expect(entries.map((e) => e.idx)).toEqual(entries.map((_, i) => i));
  });

  it('names each migration with its own idx', () => {
    for (const e of entries) {
      expect(e.tag.slice(0, 4), `tag ${e.tag}`).toBe(pad(e.idx));
    }
  });

  it('dates each entry strictly after the one before it', () => {
    for (let i = 1; i < entries.length; i++) {
      expect(
        entries[i].when,
        `${entries[i].tag} must be newer than ${entries[i - 1].tag}, or a database that has the earlier one skips it`,
      ).toBeGreaterThan(entries[i - 1].when);
    }
  });

  it('has exactly one .sql file and one snapshot per entry, and none without an entry', () => {
    const sqlFiles = readdirSync(drizzleDir).filter((f) => f.endsWith('.sql')).sort();
    const snapshots = readdirSync(metaDir).filter((f) => f.endsWith('_snapshot.json')).sort();
    expect(sqlFiles).toEqual(entries.map((e) => `${e.tag}.sql`).sort());
    expect(snapshots).toEqual(entries.map((e) => `${pad(e.idx)}_snapshot.json`).sort());
    for (const e of entries) {
      expect(existsSync(join(drizzleDir, `${e.tag}.sql`)), e.tag).toBe(true);
    }
  });

  it('chains each snapshot to the one before it', () => {
    const snapshots: Snapshot[] = entries.map((e) =>
      JSON.parse(readFileSync(join(metaDir, `${pad(e.idx)}_snapshot.json`), 'utf8')),
    );
    for (let i = 1; i < snapshots.length; i++) {
      expect(snapshots[i].prevId, `snapshot ${pad(entries[i].idx)}`).toBe(snapshots[i - 1].id);
    }
  });
});
