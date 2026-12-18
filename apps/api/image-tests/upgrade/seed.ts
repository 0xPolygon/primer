import { call, fillPath, type Actor, type Person, type Reply } from './client.ts';

/**
 * What the last release is given to hold, created through its own HTTP API:
 * three API keys (one without scopes, which that release still allowed), and
 * a document with one version, a thread with a reply, and a collaborator.
 *
 * Fixed names, titles and bodies in a fixed order, so that two runs create the
 * same things. The ids are the server's own and differ between runs, which
 * does not matter: the comparison is between two answers within one run.
 * None of the names collides with the people migrations create
 * (mock-user-1, mock-user-2, service-claude).
 */

export const KEY_NAMES = ['laptop script', 'reader', 'writer'] as const;
export type KeyName = (typeof KEY_NAMES)[number];

export interface Seeded {
  /** Step name to the id the server gave it. */
  ids: Record<string, string>;
  /** The plaintext keys. Held in memory for the run only; never printed. */
  keys: Record<KeyName, { token: string; owner: Person }>;
}

const owner: Actor = { person: 'mock-user-1' };
const reviewer: Actor = { person: 'mock-user-2' };

const DOCUMENT_HTML = [
  '<!doctype html>',
  '<html><head><title>Upgrade check</title></head>',
  '<body><h1>Upgrade check</h1><p>This document was written by the release before the upgrade.</p></body>',
  '</html>',
].join('\n');

/** The error code and message of a failed create; never the rest of the body, which for a key holds the key. */
function refusal(reply: Reply): string {
  const b = reply.body;
  if (typeof b === 'object' && b !== null) {
    const { error, message } = b as { error?: unknown; message?: unknown };
    return [error, message].filter((x) => typeof x === 'string').join(': ');
  }
  return '';
}

export async function seed(base: string): Promise<Seeded> {
  const ids: Record<string, string> = {};

  async function step(name: string, actor: Actor, method: string, pattern: string, body?: unknown): Promise<Reply> {
    const reply = await call(base, actor, method, fillPath(pattern, ids), body);
    if (reply.status < 200 || reply.status > 299) {
      throw new Error(`seed step "${name}" (${method} ${pattern}) answered ${reply.status} ${refusal(reply)}`.trim());
    }
    return reply;
  }

  async function mintKey(name: KeyName, scopes?: string[]): Promise<{ token: string; owner: Person }> {
    const reply = await step(name, owner, 'POST', '/api/tokens', scopes ? { name, scopes } : { name });
    const minted = reply.body as { token: string; summary: { id: string } };
    ids[name] = minted.summary.id;
    return { token: minted.token, owner: 'mock-user-1' };
  }

  // A key with no scopes: the release before the cutover allowed it, and read it as unrestricted.
  const laptop = await mintKey('laptop script');
  const reader = await mintKey('reader', ['documents:read']);
  const writer = await mintKey('writer', ['documents:read', 'documents:write']);

  const form = new FormData();
  form.set('file', new Blob([DOCUMENT_HTML], { type: 'text/html' }), 'upgrade-check.html');
  form.set('title', 'Upgrade check');
  form.set('description', 'Written through the API of the release before the upgrade.');
  const upload = (await step('document', owner, 'POST', '/api/upload', form)).body as {
    documentId: string;
    versionId: string;
  };
  ids.document = upload.documentId;
  ids.version = upload.versionId;

  await step('collaborator', owner, 'POST', '/api/documents/:document/collaborators', {
    userId: 'mock-user-2',
    role: 'editor',
  });

  const thread = (
    await step('thread', owner, 'POST', '/api/versions/:version/threads', {
      anchor: { type: 'text-range', selectorText: 'written by the release', start: 18, end: 40 },
      body: 'Is this sentence still here after the upgrade?',
    })
  ).body as { id: string };
  ids.thread = thread.id;

  const reply = (await step('reply', reviewer, 'POST', '/api/threads/:thread/comments', { body: 'It should be.' }))
    .body as { comment: { id: string } };
  ids.reply = reply.comment.id;

  return { ids, keys: { 'laptop script': laptop, reader, writer } };
}
