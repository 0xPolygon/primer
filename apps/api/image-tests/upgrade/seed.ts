import { createHash } from 'node:crypto';

import type { Actor, Person, Provider, Reply } from './client.ts';

import { call, fillPath, PERSONS, signIn } from './client.ts';
import { PEOPLE } from './idp.ts';

/**
 * What the last release is given to hold, created through its own HTTP API.
 * The people of the identity provider's table (idp.ts) sign in through
 * the provider first; their sessions are kept, so the same sessions can be
 * used after the upgrade. Then the first two create one of everything a person can
 * create there; the third (the stranger) creates nothing and is given no role:
 *
 * - API keys, with and without scopes, for each of the first two, and a key from the old device login;
 *   a key that is used once and then revoked;
 * - an OAuth grant to a connector (register, authorize, consent, token with PKCE), with its
 *   access and refresh tokens;
 * - a service account with two scoped tokens (an admin makes them), one of which is kept;
 * - three documents: one visible to the organisation, with a second version,
 *   two threads on the first (one resolved, one resolved and reopened) and one
 *   on the second, each with a reply, a collaborator, events, a folder and an
 *   external share with a recipient; one private; and one with a responder;
 * - a collaborator of each role, on different documents;
 * - a private document from which a person was added and then removed, and a document that was trashed.
 *
 * Fixed names, titles and bodies in a fixed order, so that two runs create the
 * same things. The ids are the server's own and differ between runs, which
 * does not matter: the comparison is between two answers within one run.
 * None of the names collides with the users migrations create (the two
 * development personas and service-claude).
 *
 * A step marked `removedAfter: '<version>'` exists only up to that release. It
 * runs when the old version is at or below it. The same seed is run once more
 * against the new version on an empty database (upgrade.spec.ts), where it
 * skips the steps whose removedAfter is at or below the old version: a pull
 * request that removes or changes a create route a step uses fails there,
 * and its author fixes the route or marks the step.
 */

/** Keys of the two people that are live on the last release. */
export const KEY_NAMES = ['laptop script', 'reader', 'writer', 'reviewer script', 'reviewer reader', 'device login'] as const;

/**
 * Every credential the seed holds the plaintext of: the keys above, a token of the service account,
 * the connector's access token, and a key that was revoked. Each needs a probe it is refused on
 * (reads.ts; coverage.spec.ts checks).
 */
export const CREDENTIAL_NAMES = [...KEY_NAMES, 'service token', 'connector token', 'revoked key'] as const;
export type KeyName = (typeof CREDENTIAL_NAMES)[number];

/**
 * The people with no access, and the states that shut a person out, that the seed makes: a person
 * with no role on a private document, one who was added to a document and removed again, and a
 * document that was trashed. Each needs a probe it is refused on (reads.ts `covers`; coverage.spec.ts checks).
 */
export const PEOPLE_AND_STATES = ['stranger', 'removed collaborator', 'trashed document'] as const;
export type PersonOrState = (typeof PEOPLE_AND_STATES)[number];

export interface Seeded {
  /** Step name to the id the server gave it. */
  ids: Record<string, string>;
  /**
   * The plaintext credentials, and the id each answers as. Held in memory for the run only; never
   * printed. A step that was skipped has none.
   */
  keys: Partial<Record<KeyName, { token: string; owner: string }>>;
  /** Each person's session cookie, made by signing in on the version seeded. Never printed. */
  sessions: Record<Person, string>;
  /** The connector's client id and the tokens its grant was given. Never printed. Absent where the step was skipped. */
  connector?: { clientId: string; accessToken: string; refreshToken: string; owner: Person };
}

/** The connector holds no credential of its own when it registers or trades a code. */
export const CONNECTOR: Actor = { client: 'the connector' };

export interface SeedTarget {
  /** The version being seeded: the last release, or this branch's image on an empty database. */
  target: 'old' | 'new';
  /** The version of the last release, as in `expected/from-<version>.ts`. */
  oldVersion: string;
}

export function keyOf(seeded: Seeded, name: KeyName): { token: string; owner: string } {
  const key = seeded.keys[name];
  if (key === undefined) throw new Error(`the seed made no key "${name}"`);
  return key;
}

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

export async function seed(base: string, on: SeedTarget, provider: Provider): Promise<Seeded> {
  const ids: Record<string, string> = {};
  const keys: Seeded['keys'] = {};
  let connector: Seeded['connector'];
  const sessions = {} as Record<Person, string>;
  for (const person of PERSONS) sessions[person] = await signIn(base, person, provider);
  const as = (person: Person): Actor => ({ person, session: sessions[person] });
  const owner = as('seed-owner');
  const reviewer = as('seed-reviewer');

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
    const reply = await step(name, as(person), 'POST', '/api/tokens', scopes ? { name, scopes } : { name });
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
   * trades the code for a key. The approval is the person's own request (their session); the key is
   * named by the client label. The first poll after the approval is the one that mints, since a
   * second poll within the interval is told to slow down. The code and the key stay in memory.
   */
  async function deviceLogin(options: { name: KeyName; person: Person; removedAfter: string }): Promise<void> {
    const { name, person, removedAfter } = options;
    if (!runs(removedAfter)) return;
    const actor = as(person);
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

  /** A redirect the step must answer with; returns where it points. */
  async function redirectStep(name: string, actor: Actor, method: string, pattern: string, body?: unknown): Promise<URL> {
    const reply = await call(base, actor, method, fillPath(pattern, ids), body);
    if (reply.status !== 302 || !reply.location) {
      throw new Error(`seed step "${name}" (${method} ${pattern}) answered ${reply.status} ${refusal(reply)}, not a redirect`.trim());
    }
    return new URL(reply.location, base);
  }

  /**
   * An OAuth grant, made the way a connector and its person make one: the
   * connector registers, sends the person to authorize with a PKCE challenge,
   * the person (in their session) approves on the consent page, and the
   * connector trades the code and its verifier for an access and a refresh
   * token. The verifier and state are fixed strings, as the rest of the seed
   * is; the tokens stay in memory.
   */
  async function connectorGrant(options: { person: Person; removedAfter: string }): Promise<void> {
    const { person, removedAfter } = options;
    if (!runs(removedAfter)) return;
    const redirectUri = 'http://127.0.0.1/upgrade-check/callback';
    const registered = (
      await step('connector', CONNECTOR, 'POST', '/oauth/register', {
        client_name: 'Upgrade check connector',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
      })
    ).body as { client_id: string };
    const clientId = registered.client_id;
    const verifier = 'upgrade-check-code-verifier-0123456789-abcdefghijklmnop';
    const request = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: 'upgrade-check-state',
      scope: 'primer',
    });
    // The first time, the person is shown the consent page and approves it.
    await step('connector authorize', as(person), 'GET', `/oauth/authorize?${request.toString()}`);
    const back = await redirectStep(
      'connector consent',
      as(person),
      'POST',
      '/oauth/consent',
      new URLSearchParams([...request, ['decision', 'allow']]),
    );
    const code = back.searchParams.get('code');
    if (back.searchParams.get('state') !== 'upgrade-check-state' || !code) {
      throw new Error(`seed step "connector consent" redirected without a code and the state it was sent (${back.searchParams.get('error') ?? 'no error'})`);
    }
    const tokens = (
      await step(
        'connector token',
        CONNECTOR,
        'POST',
        '/oauth/token',
        new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          code_verifier: verifier,
          redirect_uri: redirectUri,
          client_id: clientId,
        }),
      )
    ).body as { access_token: string; refresh_token: string };
    connector = { clientId, accessToken: tokens.access_token, refreshToken: tokens.refresh_token, owner: person };
    keys['connector token'] = { token: tokens.access_token, owner: person };
  }

  /**
   * A key that worked and was then revoked by its owner. It is used once first, so that a refusal
   * afterwards can only be the revocation.
   */
  async function revokedKey(name: KeyName, person: Person, scopes: string[]): Promise<void> {
    await mintKey(name, person, scopes);
    const key = keys[name];
    if (key === undefined) throw new Error(`the seed made no key "${name}"`);
    const used = await call(base, { key: name, ...key }, 'GET', '/api/me');
    if (used.status !== 200) throw new Error(`seed step "${name} used" answered ${used.status}: the key did not work before it was revoked`);
    ids.revokedkey = ids[name];
    await step(`${name} revoked`, as(person), 'DELETE', '/api/tokens/:revokedkey');
  }

  // Keys with no scopes: the release before the cutover allowed them, and read them as unrestricted.
  // This release no longer takes a key without scopes, so the step ends with the release before it.
  await mintKey('laptop script', 'seed-owner', undefined, '0.5.0');
  await mintKey('reader', 'seed-owner', ['documents:read']);
  await mintKey('writer', 'seed-owner', ['documents:read', 'documents:write']);
  await mintKey('reviewer script', 'seed-reviewer', undefined, '0.5.0');
  await mintKey('reviewer reader', 'seed-reviewer', ['documents:read']);
  await revokedKey('revoked key', 'seed-owner', ['documents:read']);
  // This release has no device login (its routes are gone), so the step ends with the release before it.
  await deviceLogin({ name: 'device login', person: 'seed-owner', removedAfter: '0.5.0' });
  // This release's consent page is another form (a one-time form token and the bundles ticked), which
  // a person fills in rather than a client, so the step ends with the release before it.
  await connectorGrant({ person: 'seed-owner', removedAfter: '0.5.0' });

  // A service account, and tokens an admin makes for it (the provider's first person is the admin).
  const account = (await step('account', owner, 'POST', '/api/service-accounts', { name: 'Upgrade check bot' })).body as {
    serviceAccount: { id: string };
  };
  ids.account = account.serviceAccount.id;
  // The first token is kept (plaintext in memory only, like a person's key) and used by the reads.
  const botReader = (
    await step('bot reader', owner, 'POST', '/api/service-accounts/:account/tokens', {
      name: 'bot reader',
      scopes: ['documents:read'],
    })
  ).body as { token: string };
  keys['service token'] = { token: botReader.token, owner: ids.account };
  await step('bot writer', owner, 'POST', '/api/service-accounts/:account/tokens', {
    name: 'bot writer',
    scopes: ['documents:read', 'documents:write'],
  });

  // The organisation-visible document (a document is that unless it is made private).
  await upload('document', 'Upgrade check', 'This document was written by the release before the upgrade.');
  ids.version = ids['document version'];

  await step('editor', owner, 'POST', '/api/documents/:document/collaborators', { userId: PEOPLE['seed-reviewer'].sub, role: 'editor' });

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
  await step('commenter', owner, 'POST', '/api/documents/:private/collaborators', {
    userId: PEOPLE['seed-reviewer'].sub,
    role: 'commenter',
  });
  ids.privateversion = ids['private version'];

  // A document with a responder, who writes an event.
  await upload('reviewed', 'Reviewed upgrade check', 'A responder answers this one through an event.');
  await step('responder', owner, 'POST', '/api/documents/:reviewed/collaborators', {
    userId: PEOPLE['seed-reviewer'].sub,
    role: 'responder',
  });
  await step('responder event', reviewer, 'POST', '/api/documents/:reviewed/events', {
    events: [{ audience: 'author', namespace: 'upgrade-check', type: 'answered', payload: { answer: 'yes' } }],
  });

  // A private document with two commenters, one of whom is removed again: the other stays.
  await upload('removed', 'Removed collaborator check', 'A person who was added here and then removed cannot read this.');
  ids.removedversion = ids['removed version'];
  await step('made private again', owner, 'PATCH', '/api/documents/:removed', { visibility: 'private' });
  await step('commenter who stays', owner, 'POST', '/api/documents/:removed/collaborators', {
    userId: PEOPLE['seed-reviewer'].sub,
    role: 'commenter',
  });
  await step('commenter to remove', owner, 'POST', '/api/documents/:removed/collaborators', {
    userId: PEOPLE['seed-stranger'].sub,
    role: 'commenter',
  });
  await step('commenter removed', owner, 'DELETE', `/api/documents/:removed/collaborators/${PEOPLE['seed-stranger'].sub}`);

  // A document that is trashed: it leaves the library and every read.
  await upload('trashed', 'Trashed upgrade check', 'This document is trashed before the upgrade.');
  await step('trashed', owner, 'DELETE', '/api/documents/:trashed');

  return { ids, keys, sessions, ...(connector ? { connector } : {}) };
}
