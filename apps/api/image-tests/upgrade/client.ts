/**
 * HTTP as the two people mock sign-in offers, or as one of their API keys.
 * Only HTTP: the upgrade test reaches the server the way a client would.
 */

export type Person = 'mock-user-1' | 'mock-user-2';

export type Actor = { person: Person } | { key: string; token: string; owner: Person };

export interface Reply {
  status: number;
  body: unknown;
}

const MOCK_USER_COOKIE = 'primer_mock_user';

function otherPerson(p: Person): Person {
  return p === 'mock-user-1' ? 'mock-user-2' : 'mock-user-1';
}

export function actorName(actor: Actor): string {
  return 'person' in actor ? actor.person : `key "${actor.key}"`;
}

/** Puts the seed's ids into a path written with step names: `/api/versions/:version/threads`. */
export function fillPath(pattern: string, ids: Readonly<Record<string, string>>): string {
  return pattern.replace(/:([a-z]+)/g, (_, name: string) => {
    const id = ids[name];
    if (id === undefined) throw new Error(`no seed step named "${name}" for ${pattern}`);
    return encodeURIComponent(id);
  });
}

export async function call(base: string, actor: Actor, method: string, path: string, body?: unknown): Promise<Reply> {
  const headers: Record<string, string> = {};
  if ('person' in actor) {
    headers.cookie = `${MOCK_USER_COOKIE}=${actor.person}`;
    if (method !== 'GET') headers['x-primer-csrf'] = '1';
  } else {
    headers.authorization = `Bearer ${actor.token}`;
    // Under mock sign-in a key the server does not accept falls through to a
    // mock person instead of being refused. Naming the other person here makes
    // that visible: a refused key answers as the wrong person.
    headers.cookie = `${MOCK_USER_COOKIE}=${otherPerson(actor.owner)}`;
  }
  let payload: BodyInit | undefined;
  if (body instanceof FormData) {
    payload = body;
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(new URL(path, base), {
    method,
    headers,
    body: payload,
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  const json = (res.headers.get('content-type') ?? '').includes('application/json');
  return { status: res.status, body: json && text !== '' ? JSON.parse(text) : text };
}
