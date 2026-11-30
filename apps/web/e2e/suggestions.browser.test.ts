// A commenter's suggestion appears for the owner; accepting it changes the
// document and rejecting it leaves the document as it was (chunk 3, Lane A,
// test 1). Everything goes through Primer's own auth: y/hub asks the API about
// every socket, as a commenter and as the owner.
//
// Needs, running before this starts:
//   - Postgres, migrated, at DATABASE_URL
//   - y/hub (Redis, Postgres) with Primer's auth plugin at YHUB_URL, asking the
//     API on PRIMER_API_PORT: PRIMER_INTERNAL_URL=http://host.docker.internal:<PRIMER_API_PORT>
//   - Google Chrome installed (launched through playwright-core)
// The test starts the API (AUTH_MODE=mock) on PRIMER_API_PORT and the web dev server
// on PRIMER_WEB_PORT itself.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import * as Y from '@y/y';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const YHUB_URL = process.env.YHUB_URL ?? 'http://localhost:4400';
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://primer:primer_local_dev@localhost:5432/primer';
const INTERNAL_SECRET = process.env.PRIMER_INTERNAL_SECRET ?? 'primer_local_internal_secret';
const API_PORT = process.env.PRIMER_API_PORT ?? '3000';
const WEB_PORT = process.env.PRIMER_WEB_PORT ?? '5174';
const WEB = `http://localhost:${WEB_PORT}`;
const API = `http://localhost:${API_PORT}`;
const repo = resolve(import.meta.dirname, '../../..');

const OWNER = 'mock-user-1';
const COMMENTER = 'mock-user-2';

const children: ChildProcess[] = [];
let browser: Browser;

function start(cmd: string, args: string[], cwd: string, env: Record<string, string>): void {
  children.push(spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: 'ignore', detached: false }));
}

async function waitFor(url: string, ms = 60_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} did not come up`);
}

beforeAll(async () => {
  start('pnpm', ['exec', 'tsx', 'src/index.ts'], join(repo, 'apps/api'), {
    DATABASE_URL,
    AUTH_MODE: 'mock',
    // The address the live route hands the browser: the web server, which proxies /hub/ to y/hub.
    AUTH_BASE_URL: WEB,
    PORT: API_PORT,
    STORAGE_ROOT: mkdtempSync(join(tmpdir(), 'primer-e2e-')),
    YHUB_URL,
    PRIMER_INTERNAL_SECRET: INTERNAL_SECRET,
    LOG_LEVEL: 'warn',
  });
  start('pnpm', ['exec', 'vite', '--port', WEB_PORT, '--strictPort'], join(repo, 'apps/web'), {
    PRIMER_API_PORT: API_PORT,
    YHUB_PORT: new URL(YHUB_URL).port,
  });
  await Promise.all([waitFor(`${API}/api/health`), waitFor(`${WEB}/`)]);
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});

afterAll(async () => {
  await browser?.close();
  for (const child of children) child.kill('SIGTERM');
});

/** A private live document owned by the owner, with the second persona as commenter. */
async function createDoc(): Promise<string> {
  const form = new FormData();
  // A new live document starts with its upload's text: the text everyone works on.
  form.append('file', new Blob(['ship on friday'], { type: 'text/markdown' }), 'live.md');
  form.append('title', 'Suggestions e2e');
  form.append('mode', 'live');
  const seed = await fetch(`${API}/api/upload`, { method: 'POST', headers: { 'X-Primer-Csrf': '1' }, body: form });
  expect(seed.status).toBe(200);
  const { documentId } = (await seed.json()) as { documentId: string };
  const json = { 'content-type': 'application/json', 'X-Primer-Csrf': '1' };
  const priv = await fetch(`${API}/api/documents/${documentId}`, { method: 'PATCH', headers: json, body: JSON.stringify({ visibility: 'private' }) });
  expect(priv.status).toBe(200);
  const add = await fetch(`${API}/api/documents/${documentId}/collaborators`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ userId: COMMENTER, role: 'commenter' }),
  });
  expect(add.status).toBe(201);
  return documentId;
}

/** What y/hub holds for the document's main branch, as text (the server's truth, not any browser's). */
async function mainText(documentId: string): Promise<string> {
  const res = await fetch(`${YHUB_URL}/api/ydoc/v1/primer/${documentId}`, {
    headers: { 'x-primer-internal': INTERNAL_SECRET, accept: 'application/json' },
  });
  expect(res.status).toBe(200);
  const { doc } = (await res.json()) as { doc: string };
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, Uint8Array.from(Buffer.from(doc, 'base64')));
  return ydoc.get('prosemirror').toString().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

async function open(persona: string, documentId: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: WEB });
  await context.addCookies([{ name: 'primer_mock_user', value: persona, url: WEB }]);
  const page = await context.newPage();
  await page.goto(`/d/${documentId}`);
  await editor(page).waitFor();
  return { context, page };
}

const editor = (page: Page) => page.locator('[data-live-editor] .bn-editor').first();
const mode = (page: Page, name: string) => page.getByRole('group', { name: 'How you work on this document' }).getByRole('button', { name });

/** Selects a word of the document exactly (no caret shortcut: they differ per platform) and focuses the editor. */
async function selectWord(page: Page, text: string): Promise<void> {
  await editor(page).click();
  await page.evaluate((word) => {
    const root = document.querySelector('[data-live-editor] .bn-editor')!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent?.indexOf(word) ?? -1;
      if (at >= 0) {
        getSelection()!.setBaseAndExtent(node, at, node, at + word.length);
        return;
      }
    }
    throw new Error(`"${word}" is not in the document`);
  }, text);
}

describe('suggestions', () => {
  for (const decision of ['accept', 'reject'] as const) {
    it(`a commenter's suggestion reaches the owner, who ${decision}s it`, async () => {
      const documentId = await createDoc();
      const owner = await open(OWNER, documentId);
      await expect.poll(() => mainText(documentId), { timeout: 20_000 }).toBe('ship on friday');
      const commenter = await open(COMMENTER, documentId);

      // The owner is already reviewing when the commenter suggests "friday" -> "monday".
      await mode(owner.page, 'Reviewing').click();
      await owner.page.locator('[data-suggestion-bar]').waitFor({ timeout: 20_000 });
      await mode(commenter.page, 'Suggesting').click();
      await commenter.page.getByText('Opening suggestions…').waitFor({ state: 'detached', timeout: 20_000 });
      await selectWord(commenter.page, 'friday');
      await commenter.page.keyboard.type('monday');
      // A whole new block, suggested too.
      await commenter.page.keyboard.press('End');
      await commenter.page.keyboard.press('Enter');
      await commenter.page.keyboard.type('then tuesday');
      // Their typing never reaches the document itself.
      await commenter.page.waitForTimeout(1_000);
      expect(await mainText(documentId)).toBe('ship on friday');

      // The owner sees both words marked in the text, as the commenter's.
      const added = owner.page.locator('.bn-editor ins').filter({ hasText: 'monday' });
      await added.first().waitFor({ timeout: 20_000 });
      await expect.poll(() => added.first().getAttribute('data-user-ids'), { timeout: 20_000 }).toContain(COMMENTER);
      expect(await owner.page.locator('.bn-editor del').allInnerTexts()).toContain('friday');

      if (decision === 'accept') {
        // One at a time, from the keyboard: Next picks a suggestion, Accept applies it.
        const bar = owner.page.locator('[data-suggestion-bar]');
        for (let i = 0; i < 10 && !(await bar.getByText('No suggestions to review.').isVisible()); i++) {
          await bar.getByRole('button', { name: 'Next suggestion' }).focus();
          await owner.page.keyboard.press('Enter');
          await bar.getByText(/^Accept or reject/).waitFor();
          await bar.getByRole('button', { name: 'Accept', exact: true }).focus();
          await owner.page.keyboard.press('Enter');
          await owner.page.waitForTimeout(300);
        }
      } else {
        // Deciding on every suggestion asks first.
        owner.page.once('dialog', (dialog) => void dialog.accept());
        await owner.page.getByRole('button', { name: 'Reject all' }).click();
      }
      if (decision === 'accept') {
        await expect.poll(() => mainText(documentId), { timeout: 20_000 }).toBe('ship on monday then tuesday');
      } else {
        // Give a (wrong) write time to land before asserting nothing changed.
        await owner.page.waitForTimeout(2_000);
        expect(await mainText(documentId)).toBe('ship on friday');
        await expect.poll(() => editor(owner.page).locator('ins, del').count()).toBe(0);
      }

      await commenter.context.close();
      await owner.context.close();
    });
  }
});
