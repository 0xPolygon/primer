import { eq } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';

import type { CommentDTO, ThreadsListResponse } from '@polygonlabs/primer-api-types';

import { EventRowDTO } from '@polygonlabs/primer-api-types';

import type {App} from '../test/credentials.ts';

import { db } from '../db/client.ts';
import { comments, documents, threads, users, versions } from '../db/schema.ts';
import { MailgunNotifier } from '../notifications/mailgun.ts';
import { bearer, seedKey, withCredentialApp  } from '../test/credentials.ts';
import { asUserJson } from '../test/harness.ts';
import { getTestDatabase } from '../testing/database.ts';

const OWNER = 'mock-user-1'; // "Mock User"
const READER = 'agent-header-reader';

async function seedDoc(): Promise<{ documentId: string; versionId: string; threadId: string }> {
  const documentId = uuidv7();
  const versionId = uuidv7();
  const threadId = uuidv7();
  await db.insert(users).values({ id: READER, email: 'reader@x.test', displayName: 'Reader' });
  await db.insert(documents).values({ id: documentId, title: 'Doc', uploaderId: OWNER });
  await db.insert(versions).values({ id: versionId, documentId, versionNumber: 1, storageKey: 'k', sizeBytes: 0 });
  await db.insert(threads).values({ id: threadId, versionId, anchor: { type: 'text-range', selectorText: 'x' } });
  await db.insert(comments).values({ id: uuidv7(), threadId, authorId: READER, body: 'first' });
  return { documentId, versionId, threadId };
}

function postEvent(app: App, documentId: string, headers: Record<string, string>): Response | Promise<Response> {
  return app.request(`/api/documents/${documentId}/events`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ events: [{ namespace: 'padd', type: 'note', payload: {}, audience: 'artifact' }] }),
  });
}

function reply(app: App, threadId: string, headers: Record<string, string>): Response | Promise<Response> {
  return app.request(`/api/threads/${threadId}/comments`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body: 'agent reply' }),
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('Primer-Agent header', () => {
  it('records the agent on events and comments written through a key', async () => {
    await withCredentialApp(async (app) => {
      const { documentId, threadId } = await seedDoc();
      const key = await seedKey(OWNER, 'padd', ['documents:read', 'comments:write', 'events:write']);
      const headers = bearer(key.token, { 'primer-agent': 'researcher; label="Researcher"' });

      const ev = await postEvent(app, documentId, headers);
      expect(ev.status).toBe(201);
      const [row] = ((await ev.json()) as { events: EventRowDTO[] }).events;
      expect(row.via?.agent).toEqual({ id: 'researcher', label: 'Researcher' });
      expect(row.via?.authId).toBe(key.id);

      const res = await reply(app, threadId, headers);
      expect(res.status).toBe(201);
      const { comment } = (await res.json()) as { comment: CommentDTO };
      expect(comment.authorDisplayName).toBe('Mock User');
      expect(comment.via).toEqual({ kind: 'api_key', authId: key.id, label: 'padd', agent: { id: 'researcher', label: 'Researcher' } });
    });
  });

  it('a 64-character agent label leaves the principal as the author (D9)', async () => {
    await withCredentialApp(async (app) => {
      const { versionId, threadId } = await seedDoc();
      const key = await seedKey(OWNER, 'padd', ['documents:read', 'comments:write']);
      const label = 'R'.repeat(64);
      const res = await reply(app, threadId, bearer(key.token, { 'primer-agent': `researcher; label="${label}"` }));
      expect(res.status).toBe(201);

      const listed = await app.request(`/api/versions/${versionId}/threads`, { headers: bearer(key.token) });
      const { threads: [thread] } = (await listed.json()) as ThreadsListResponse;
      const mine = thread.comments.find((c) => c.via?.agent !== null && c.via?.agent !== undefined)!;
      // What master returns: the principal's display name, nothing added.
      expect(mine.authorDisplayName).toBe('Mock User');
      expect(mine.via?.agent?.label).toBe(label);
      expect(mine.via?.label).toBe('padd');
    });
  });

  it('a label is cut at 64 characters, never inside an emoji', async () => {
    await withCredentialApp(async (app) => {
      const { threadId } = await seedDoc();
      // 63 + an emoji (two UTF-16 units) + more: a cut at 64 units would split the emoji.
      const name = `${'k'.repeat(63)}\u{1F600}tail`;
      const key = await seedKey(OWNER, name, ['documents:read', 'comments:write']);
      const res = await reply(app, threadId, bearer(key.token));
      expect(res.status).toBe(201);
      const { comment } = (await res.json()) as { comment: CommentDTO };
      expect(comment.via?.label).toBe(`${'k'.repeat(63)}\u{1F600}`);
    });
  });

  it('is refused on a session and when sent twice', async () => {
    await withCredentialApp(async (app) => {
      const { documentId } = await seedDoc();
      const session = await postEvent(app, documentId, {
        ...asUserJson(OWNER),
        'primer-agent': 'researcher; label="Researcher"',
      });
      expect(session.status).toBe(400);
      expect(((await session.json()) as { error: string }).error).toBe('invalid_agent_header');

      const key = await seedKey(OWNER, 'padd', ['events:write']);
      const headers = new Headers(bearer(key.token));
      headers.append('primer-agent', 'a; label="A"');
      headers.append('primer-agent', 'b; label="B"');
      const twice = await app.request(`/api/documents/${documentId}/events`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ events: [{ namespace: 'padd', type: 'note', payload: {}, audience: 'artifact' }] }),
      });
      expect(twice.status).toBe(400);
    });
  });

  it('stores a hostile label normalised; the email names only the principal', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const notifier = new MailgunNotifier({
      db: getTestDatabase(),
      apiKey: 'k',
      domain: 'mg.example',
      fromAddress: 'primer@mg.example',
      appBaseUrl: 'https://primer.example',
    });
    await withCredentialApp(
      async (app) => {
        const { threadId } = await seedDoc();
        const key = await seedKey(OWNER, 'padd', ['comments:write']);
        // The header carries the UTF-8 bytes of an RLO override (U+202E).
        const label = Buffer.from('Re‮searcher<script>', 'utf8').toString('latin1');
        const res = await reply(app, threadId, bearer(key.token, { 'primer-agent': `researcher; label="${label}"` }));
        expect(res.status).toBe(201);
        const { comment } = (await res.json()) as { comment: CommentDTO };

        const [stored] = await db.select({ via: comments.via }).from(comments).where(eq(comments.id, comment.id));
        expect(stored.via?.agent?.label).toBe('Researcher<script>');

        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
        const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
        const html = new URLSearchParams(String(calls[0][1].body)).get('html') ?? '';
        expect(html).toContain('Mock User');
        expect(html).not.toContain('Researcher');
      },
      { notifier },
    );
  });
});

describe('Primer-Agent header refusals', () => {
  const refusal = {
    error: 'invalid_agent_header',
    message: 'Primer-Agent is one `<id>; label="<label>"` value, sent only with a Primer bearer token.',
  };

  it('refuses a malformed value, an empty label and a session with the same 400 body', async () => {
    await withCredentialApp(async (app) => {
      const { documentId } = await seedDoc();
      const key = await seedKey(OWNER, 'padd', ['events:write']);
      for (const value of ['researcher', 'researcher; label=Researcher', 'bad id; label="X"', 'researcher; label=""', 'researcher; label="   "']) {
        const res = await postEvent(app, documentId, { ...bearer(key.token), 'primer-agent': value });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual(refusal);
      }
      const session = await postEvent(app, documentId, {
        ...asUserJson(OWNER),
        'primer-agent': 'researcher; label="Researcher"',
      });
      expect(session.status).toBe(400);
      expect(await session.json()).toEqual(refusal);
    });
  });

  it('accepts surrounding whitespace and escaped quotes in the label', async () => {
    await withCredentialApp(async (app) => {
      const { documentId } = await seedDoc();
      const key = await seedKey(OWNER, 'padd', ['events:write']);
      const res = await postEvent(app, documentId, {
        ...bearer(key.token),
        'primer-agent': '  researcher;   label="The \\"R\\" one"  ',
      });
      expect(res.status).toBe(201);
      const [row] = z.object({ events: z.array(EventRowDTO) }).parse(await res.json()).events;
      expect(row.via?.agent).toEqual({ id: 'researcher', label: 'The "R" one' });
    });
  });
});
