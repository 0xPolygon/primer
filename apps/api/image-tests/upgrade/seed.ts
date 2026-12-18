import { call, fillPath, type Actor, type Person, type Reply } from './client.ts';

/**
 * What the last release is given to hold, created through its own HTTP API.
 * Both people create one of everything a person can create there:
 *
 * - API keys, with and without scopes, for each person, and a key from the old device login;
 * - a service account with two scoped tokens (an admin makes them);
 * - three documents: one visible to the organisation, with a second version,
 *   two threads on the first (one resolved, one resolved and reopened) and one
 *   on the second, each with a reply, a collaborator, events, a folder and an
 *   external share with a recipient; one private; and one with a responder;
 * - a collaborator of each role, on different documents.
 *
 * Fixed names, titles and bodies in a fixed order, so that two runs create the
 * same things. The ids are the server's own and differ between runs, which
 * does not matter: the comparison is between two answers within one run.
 * None of the names collides with the people migrations create
 * (mock-user-1, mock-user-2, service-claude).
 *
 * A step marked `removedAfter: '<version>'` exists only up to that release. It
 * runs when the old version is at or below it. The same seed is run once more
 * against the new version on an empty database (upgrade.spec.ts), where it
 * skips the steps whose removedAfter is at or below the old version: a pull
 * request that removes or changes a create route a step uses fails there,
 * and its author fixes the route or marks the step.
 */

export const KEY_NAMES = ['laptop script', 'reader', 'writer', 'reviewer script', 'reviewer reader', 'device login'] as const;
export type KeyName = (typeof KEY_NAMES)[number];

export interface Seeded {
  /** Step name to the id the server gave it. */
  ids: Record<string, string>;
  /** The plaintext keys. Held in memory for the run only; never printed. A step that was skipped has none. */
  keys: Partial<Record<KeyName, { token: string; owner: Person }>>;
}

export interface SeedTarget {
  /** The version being seeded: the last release, or this branch's image on an empty database. */
  target: 'old' | 'new';
  /** The version of the last release, as in `expected/from-<version>.ts`. */
  oldVersion: string;
}

export function keyOf(seeded: Seeded, name: KeyName): { token: string; owner: Person } {
  const key = seeded.keys[name];
  if (key === undefined) throw new Error(`the seed made no key "${name}"`);
  return key;
}

const owner: Actor = { person: 'mock-user-1' };
const reviewer: Actor = { person: 'mock-user-2' };

function html(title: string, sentence: string): string {
  return [
    '<!doctype html>',
    `<html><head><title>${title}</title></head>`,
    `<body><h1>${title}</h1><p>${sentence}</p></body>`,
    '</html>',
  ].join('\n');
}

/** Numeric x.y.z order; a pre-release suffix is ignored. */
export function isAtOrBelow(version: string, bound: string): boolean {
  const a = version.split('-')[0].split('.').map(Number);
  const b = bound.split('-')[0].split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d < 0;
  }
  return true;
}

/** The error code and message of a failed create; never the rest of the body, which for a key holds the key. */
function refusal(reply: Reply): string {
  const b = reply.body;
  if (typeof b === 'object' && b !== null) {
    const { error, message } = b as { error?: unknown; message?: unknown };
    return [error, message].filter((x) => typeof x === 'string').join(': ');
  }
  return '';
}

export async function seed(base: string, on: SeedTarget): Promise<Seeded> {
  const ids: Record<string, string> = {};
  const keys: Seeded['keys'] = {};

  /** Whether a step marked removedAfter exists on the version being seeded. */
  function runs(removedAfter: string | undefined): boolean {
    if (removedAfter === undefined) return true;
    return on.target === 'old' ? isAtOrBelow(on.oldVersion, removedAfter) : !isAtOrBelow(removedAfter, on.oldVersion);
  }

  async function step(name: string, actor: Actor, method: string, pattern: string, body?: unknown): Promise<Reply> {
    const reply = await call(base, actor, method, fillPath(pattern, ids), body);
    if (reply.status < 200 || reply.status > 299) {
      const hint =
        on.target === 'new'
          ? '. This is the seed run on this branch\'s image: a route the step uses was removed or changed; fix the route, or mark the step removedAfter.'
          : '';
      throw new Error(`seed step "${name}" (${method} ${pattern}) answered ${reply.status} ${refusal(reply)}${hint}`.trim());
    }
    return reply;
  }

  async function mintKey(
    name: KeyName,
    person: Person,
    scopes?: string[],
    removedAfter?: string,
  ): Promise<void> {
    if (!runs(removedAfter)) return;
    const actor: Actor = { person };
    const reply = await step(name, actor, 'POST', '/api/tokens', scopes ? { name, scopes } : { name });
    const minted = reply.body as { token: string; summary: { id: string } };
    ids[name] = minted.summary.id;
    keys[name] = { token: minted.token, owner: person };
  }

  async function upload(name: string, title: string, sentence: string): Promise<void> {
    const form = new FormData();
    form.set('file', new Blob([html(title, sentence)], { type: 'text/html' }), `${name}.html`);
    form.set('title', title);
    form.set('description', `Written through the API of the release before the upgrade (${name}).`);
    const made = (await step(name, owner, 'POST', '/api/upload', form)).body as { documentId: string; versionId: string };
    ids[name] = made.documentId;
    ids[`${name} version`] = made.versionId;
  }

  /** A thread and a reply to it. `id` is one lowercase word, so that a path can name it. */
  async function thread(
    id: string,
    name: string,
    versionPattern: string,
    opener: Actor,
    replier: Actor,
    anchor: { selectorText: string; start: number; end: number },
    body: string,
    answer: string,
  ): Promise<void> {
    const made = (
      await step(name, opener, 'POST', versionPattern, { anchor: { type: 'text-range', ...anchor }, body })
    ).body as { id: string };
    ids[id] = made.id;
    await step(`${name} reply`, replier, 'POST', `/api/threads/:${id}/comments`, { body: answer });
  }

  /**
   * A key from the old device login: the client asks for a code, a person approves it, the client
   * trades the code for a key. The approval is the person's own request (mock sign-in); the key is
   * named by the client label. The first poll after the approval is the one that mints, since a
   * second poll within the interval is told to slow down. The code and the key stay in memory.
   */
  async function deviceLogin(options: { name: KeyName; person: Person; removedAfter: string }): Promise<void> {
    const { name, person, removedAfter } = options;
    if (!runs(removedAfter)) return;
    const actor: Actor = { person };
    const started = (await step(`${name} authorize`, actor, 'POST', '/api/device/authorize', { clientLabel: name })).body as {
      deviceCode: string;
      userCode: string;
    };
    ids.usercode = started.userCode;
    await step(`${name} approve`, actor, 'POST', '/api/device/approve', { userCode: started.userCode });
    const minted = (await step(`${name} token`, actor, 'POST', '/api/device/token', { deviceCode: started.deviceCode })).body as {
      token: string;
      tokenId: string;
    };
    ids[name] = minted.tokenId;
    keys[name] = { token: minted.token, owner: person };
  }

  // Keys with no scopes: the release before the cutover allowed them, and read them as unrestricted.
  // This release no longer takes a key without scopes, so the step ends with the release before it.
  await mintKey('laptop script', 'mock-user-1', undefined, '0.5.0');
  await mintKey('reader', 'mock-user-1', ['documents:read']);
  await mintKey('writer', 'mock-user-1', ['documents:read', 'documents:write']);
  await mintKey('reviewer script', 'mock-user-2', undefined, '0.5.0');
  await mintKey('reviewer reader', 'mock-user-2', ['documents:read']);
  // This release has no device login (its routes are gone), so the step ends with the release before it.
  await deviceLogin({ name: 'device login', person: 'mock-user-1', removedAfter: '0.5.0' });

  // A service account, and tokens an admin makes for it (mock-user-1 is the admin).
  const account = (await step('account', owner, 'POST', '/api/service-accounts', { name: 'Upgrade check bot' })).body as {
    serviceAccount: { id: string };
  };
  ids.account = account.serviceAccount.id;
  await step('bot reader', owner, 'POST', '/api/service-accounts/:account/tokens', {
    name: 'bot reader',
    scopes: ['documents:read'],
  });
  await step('bot writer', owner, 'POST', '/api/service-accounts/:account/tokens', {
    name: 'bot writer',
    scopes: ['documents:read', 'documents:write'],
  });

  // The organisation-visible document (a document is that unless it is made private).
  await upload('document', 'Upgrade check', 'This document was written by the release before the upgrade.');
  ids.version = ids['document version'];

  await step('editor', owner, 'POST', '/api/documents/:document/collaborators', { userId: 'mock-user-2', role: 'editor' });

  const folder = (await step('folder', owner, 'POST', '/api/folders', { name: 'Upgrade folder' })).body as { id: string };
  ids.folder = folder.id;
  await step('document in folder', owner, 'PUT', '/api/documents/:document/folder', { folderId: ids.folder });

  // Two threads on the first version. A comment on a version is only taken while it is the latest.
  await thread(
    'firstthread',
    'first thread',
    '/api/versions/:version/threads',
    owner,
    reviewer,
    { selectorText: 'written by the release', start: 18, end: 40 },
    'Is this sentence still here after the upgrade?',
    'It should be.',
  );
  await thread(
    'secondthread',
    'second thread',
    '/api/versions/:version/threads',
    reviewer,
    owner,
    { selectorText: 'Upgrade check', start: 0, end: 13 },
    'Is the title still here?',
    'It is.',
  );
  await step('resolve first thread', owner, 'POST', '/api/threads/:firstthread/resolve');
  await step('resolve second thread', owner, 'POST', '/api/threads/:secondthread/resolve');
  await step('reopen second thread', owner, 'POST', '/api/threads/:secondthread/reopen');

  // A second version, and a thread on it.
  const revisionForm = new FormData();
  revisionForm.set(
    'file',
    new Blob([html('Upgrade check', 'This is the second version, written before the upgrade.')], { type: 'text/html' }),
    'revision.html',
  );
  revisionForm.set('versionNote', 'The second version');
  const revision = (await step('revision', owner, 'POST', '/api/documents/:document/versions', revisionForm)).body as {
    versionId: string;
  };
  ids.revision = revision.versionId;
  await thread(
    'thirdthread',
    'third thread',
    '/api/versions/:revision/threads',
    reviewer,
    owner,
    { selectorText: 'second version', start: 12, end: 26 },
    'Does the second version read the same?',
    'It does.',
  );

  // Events: one from the owner for the collaborators, one from the editor for the owner.
  await step('event', owner, 'POST', '/api/documents/:document/events', {
    events: [
      {
        audience: 'collaborators',
        namespace: 'upgrade-check',
        type: 'noted',
        payload: { note: 'written before the upgrade' },
        versionId: ids.version,
      },
    ],
  });
  await step('editor event', reviewer, 'POST', '/api/documents/:document/events', {
    events: [{ audience: 'author', namespace: 'upgrade-check', type: 'noted', payload: { note: 'from the editor' } }],
  });

  // An external share with a recipient, publishing the second version. The release needs no mail provider for it.
  await step('share', owner, 'POST', '/api/documents/:document/external-share');
  await step('recipient', owner, 'POST', '/api/documents/:document/external-share/recipients', {
    email: 'outside@example.com',
  });
  await step('published', owner, 'POST', '/api/documents/:document/external-share/publish', { versionId: ids.revision });

  // A private document with a commenter (a commenter role only exists on a private document).
  await upload('private', 'Private upgrade check', 'Only its owner and its commenter can read this.');
  await step('made private', owner, 'PATCH', '/api/documents/:private', { visibility: 'private' });
  await step('commenter', owner, 'POST', '/api/documents/:private/collaborators', { userId: 'mock-user-2', role: 'commenter' });

  // A document with a responder, who writes an event.
  await upload('reviewed', 'Reviewed upgrade check', 'A responder answers this one through an event.');
  await step('responder', owner, 'POST', '/api/documents/:reviewed/collaborators', { userId: 'mock-user-2', role: 'responder' });
  await step('responder event', reviewer, 'POST', '/api/documents/:reviewed/events', {
    events: [{ audience: 'author', namespace: 'upgrade-check', type: 'answered', payload: { answer: 'yes' } }],
  });

  return { ids, keys };
}
