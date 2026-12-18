/**
 * The oracle of the upgrade test.
 *
 * The same reads are answered twice on one database: by the last release, and
 * by this branch after its migrations ran at start-up. Every difference
 * between the two answers must be listed in the hand-written table for that
 * release step, and every row of the table must have happened. A difference
 * nobody listed is a migration (or a code change) doing something unplanned
 * to existing data; a row that did not happen is a migration that did not do
 * what it was written for (for example, one that drizzle silently skipped).
 *
 * Scope lists are compared as sets, since their order carries no meaning.
 * Everything else is compared exactly. Fields in the VOLATILE list (reads.ts)
 * are left out; each entry there says why.
 */

/** Marks a field that is not in the answer: added by the upgrade (before) or removed by it (after). */
export const ABSENT: unique symbol = Symbol('absent');

export interface Answer {
  status: number;
  body: unknown;
}

/** Answers keyed by the read's label, `GET /api/tokens as seed-owner`. */
export type Answers = ReadonlyMap<string, Answer>;

export interface Difference {
  read: string;
  /** `(status)` for the HTTP status, otherwise a path into the JSON body. */
  place: string;
  before: unknown;
  after: unknown;
}

export interface Volatile {
  /** Method and path pattern, without `as …`: applies to every caller. */
  read: string;
  /** May use `[*]` for any element of a list. */
  place: string;
  reason: string;
}

export interface ExpectedRow {
  read: string;
  place: string;
  /** The literal value after the upgrade, or ABSENT when the field is removed. */
  after: unknown;
  /** Where the expectation comes from: a document line, never a run's output. */
  source: string;
}

export const STATUS_PLACE = '(status)';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isScopePlace(place: string): boolean {
  return place === 'scopes' || place.endsWith('.scopes');
}

function isStringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((s) => typeof s === 'string');
}

/** Equal as JSON values; lists of strings at a scope place compare as sets. */
function same(place: string, a: unknown, b: unknown): boolean {
  if (isScopePlace(place) && isStringList(a) && isStringList(b)) {
    const sa = [...new Set(a)].sort();
    const sb = [...new Set(b)].sort();
    return sa.length === sb.length && sa.every((s, i) => s === sb[i]);
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => same(`${place}[${i}]`, x, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((k) => k in a && k in b && same(`${place}.${k}`, a[k], b[k]));
  }
  return Object.is(a, b);
}

/**
 * Lists are matched by element name when every element on both sides has a
 * unique string `name` (API keys), so that a place reads
 * `tokens[name="writer"].scopes` and does not depend on list order;
 * otherwise by position.
 */
function namedElements(list: unknown[]): Map<string, unknown> | null {
  const byName = new Map<string, unknown>();
  for (const el of list) {
    if (!isPlainObject(el) || typeof el.name !== 'string' || byName.has(el.name)) return null;
    byName.set(el.name, el);
  }
  return byName;
}

function walk(read: string, place: string, a: unknown, b: unknown, out: Difference[]): void {
  if (isScopePlace(place) && isStringList(a) && isStringList(b)) {
    if (!same(place, a, b)) out.push({ read, place, before: a, after: b });
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const na = namedElements(a);
    const nb = namedElements(b);
    if (na && nb) {
      for (const name of new Set([...na.keys(), ...nb.keys()])) {
        const at = `${place}[name=${JSON.stringify(name)}]`;
        walk(read, at, na.has(name) ? na.get(name) : ABSENT, nb.has(name) ? nb.get(name) : ABSENT, out);
      }
      return;
    }
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      walk(read, `${place}[${i}]`, i < a.length ? a[i] : ABSENT, i < b.length ? b[i] : ABSENT, out);
    }
    return;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const at = place === '' ? k : `${place}.${k}`;
      walk(read, at, k in a ? a[k] : ABSENT, k in b ? b[k] : ABSENT, out);
    }
    return;
  }
  if (!same(place, a, b)) out.push({ read, place: place === '' ? '(body)' : place, before: a, after: b });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A VOLATILE place as a pattern: `[*]` stands for any one list element; the field's own sub-fields are covered too. */
function volatilePattern(v: Volatile): RegExp {
  const body = v.place.split('[*]').map(escapeRegExp).join('\\[[^\\]]*\\]');
  return new RegExp(`^${body}($|[.[])`);
}

function isVolatile(d: Difference, volatile: readonly Volatile[]): boolean {
  return volatile.some((v) => (d.read === v.read || d.read.startsWith(`${v.read} as `)) && volatilePattern(v).test(d.place));
}

/** Every difference between two sets of answers to the same reads, VOLATILE fields left out. */
export function findDifferences(before: Answers, after: Answers, volatile: readonly Volatile[]): Difference[] {
  const out: Difference[] = [];
  for (const read of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(read);
    const b = after.get(read);
    if (!a || !b) {
      out.push({ read, place: '(read)', before: a ? 'answered' : ABSENT, after: b ? 'answered' : ABSENT });
      continue;
    }
    if (a.status !== b.status) {
      // A changed status makes the body a different kind of answer: report the status alone.
      out.push({ read, place: STATUS_PLACE, before: a.status, after: b.status });
      continue;
    }
    walk(read, '', a.body, b.body, out);
  }
  return out.filter((d) => !isVolatile(d, volatile));
}

/** Values in messages; long ones are cut. Never given a mint response body. */
export function show(v: unknown): string {
  if (v === ABSENT) return '(absent)';
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

export function formatDifference(d: Difference): string {
  return `${d.read}: ${d.place} was ${show(d.before)}, is now ${show(d.after)}`;
}

/**
 * Matches the differences found against the table, in both directions.
 * Returns one message per problem; an empty list means the upgrade did
 * exactly what the table says.
 */
export function matchTable(differences: readonly Difference[], table: readonly ExpectedRow[], tableName: string): string[] {
  const problems: string[] = [];
  const used = new Set<ExpectedRow>();
  for (const d of differences) {
    const rows = table.filter((r) => r.read === d.read && r.place === d.place);
    const hit = rows.find((r) => same(d.place, r.after, d.after));
    if (hit) {
      used.add(hit);
      continue;
    }
    if (rows.length > 0) {
      for (const r of rows) used.add(r);
      problems.push(
        `${formatDifference(d)}. ${tableName} expects ${show(rows[0].after)} here (${rows[0].source}).`,
      );
      continue;
    }
    problems.push(`${formatDifference(d)}. No row in ${tableName} lists this difference.`);
  }
  for (const r of table) {
    if (used.has(r)) continue;
    problems.push(
      `${r.read}: ${r.place} should be ${show(r.after)} after the upgrade (${r.source}), but it did not change.`,
    );
  }
  return problems;
}

/** A list with nothing in it, or an object that has list fields and whose list fields are all empty (`{"views":[],"total":0}`). */
function isEmptyAnswer(body: unknown): boolean {
  if (Array.isArray(body)) return body.length === 0;
  if (!isPlainObject(body)) return false;
  const lists = Object.values(body).filter(Array.isArray);
  return lists.length > 0 && lists.every((l) => l.length === 0);
}

export interface EmptyByDesign {
  /** The read's label, `GET /api/tokens as seed-owner`. */
  read: string;
  reason: string;
}

/**
 * A read that answers an empty list on both versions compares nothing: a
 * migration that emptied the data, or that never kept it, would not show.
 * Each such read is a problem unless it is listed with its reason, and a
 * listed read that is not in fact empty on both versions is a problem too, so
 * the list cannot outlive the reason. A read whose answer has no list in it
 * (a status, an error) is not judged here.
 */
export function findEmptyReads(before: Answers, after: Answers, byDesign: readonly EmptyByDesign[]): string[] {
  const problems: string[] = [];
  const empty = new Set<string>();
  for (const [read, a] of before) {
    const b = after.get(read);
    if (b && isEmptyAnswer(a.body) && isEmptyAnswer(b.body)) empty.add(read);
  }
  for (const read of empty) {
    if (byDesign.some((e) => e.read === read)) continue;
    problems.push(
      `${read}: the answer is empty on both versions, so the read compares nothing. Seed something it can show, ` +
        'or list it in EMPTY_BY_DESIGN (reads.ts) with the reason it is empty.',
    );
  }
  for (const e of byDesign) {
    if (empty.has(e.read)) continue;
    problems.push(
      `${e.read}: listed in EMPTY_BY_DESIGN (${e.reason}), but it is not empty on both versions. Remove the entry.`,
    );
  }
  return problems;
}

export function compareUpgrade(
  before: Answers,
  after: Answers,
  volatile: readonly Volatile[],
  table: readonly ExpectedRow[],
  tableName: string,
): string[] {
  return matchTable(findDifferences(before, after, volatile), table, tableName);
}
