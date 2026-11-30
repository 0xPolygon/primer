// Two browsers co-edit one live document, and a comment anchored to a word
// survives that word's deletion (chunk 2, Lane B test 2).
//
// Needs, running before this starts:
//   - Postgres, migrated, at DATABASE_URL (default: docker-compose.yml's primer db)
//   - docker-compose.yml's y/hub (with Primer's auth plugin) and Redis, at
//     YHUB_URL (default http://localhost:4400), with
//     PRIMER_INTERNAL_URL=http://host.docker.internal:3000 and the compose
//     PRIMER_INTERNAL_SECRET; set YHUB_PORT when it is not 4400
//   - Google Chrome installed (launched through playwright-core)
// The test starts the Primer API (AUTH_MODE=mock) and the web dev server
// itself, on PRIMER_API_PORT (default 3000) and PRIMER_WEB_PORT (default 5174). Browsers reach y/hub the production way: same
// origin under /hub/ (the Vite proxy), with their session cookie, which
// y/hub's auth plugin checks with Primer.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const YHUB_URL = process.env.YHUB_URL ?? 'http://localhost:4400';
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://primer:primer_local_dev@localhost:5432/primer';
// Ports default to 3000 / 5174; override when another dev stack holds them.
const API_PORT = process.env.PRIMER_API_PORT ?? '3000';
const WEB_PORT = process.env.PRIMER_WEB_PORT ?? '5174';
const WEB = `http://localhost:${WEB_PORT}`;
const API = `http://localhost:${API_PORT}`;
const repo = resolve(import.meta.dirname, '../../..');

const children: ChildProcess[] = [];
let browser: Browser;

function start(cmd: string, args: string[], cwd: string, env: Record<string, string>): ChildProcess {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: 'ignore', detached: false });
  children.push(child);
  return child;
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
    YHUB_URL,
    PRIMER_INTERNAL_SECRET: process.env.PRIMER_INTERNAL_SECRET ?? 'primer_local_internal_secret',
    PORT: API_PORT,
    STORAGE_ROOT: mkdtempSync(join(tmpdir(), 'primer-e2e-')),
    LOG_LEVEL: 'warn',
  });
  start('pnpm', ['exec', 'vite', '--port', WEB_PORT, '--strictPort'], join(repo, 'apps/web'), { PRIMER_API_PORT: API_PORT });
  await Promise.all([waitFor(`${API}/api/health`), waitFor(`${WEB}/`)]);
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});

afterAll(async () => {
  await browser?.close();
  for (const child of children) child.kill('SIGTERM');
});

async function open(docId: string, user = 'mock-user-1'): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: WEB });
  // The mock persona's session cookie, which y/hub forwards to Primer.
  await context.addCookies([{ name: 'primer_mock_user', value: user, url: WEB }]);
  const page = await context.newPage();
  await page.goto(`/d/${docId}`);
  await editor(page).waitFor();
  return { context, page };
}

const editor = (page: Page) => page.locator('[data-live-editor] .bn-editor').first(); // the document; comment composers come after it
/** The document's text, without the other person's cursor label or line breaks around it. */
const text = async (page: Page) =>
  (await editor(page).innerText()).replace(/Mock User/g, '').replace(/[\s\u2060]+/g, ' ').trim();

/** Double-clicks `word` itself (not the middle of its block), selecting it. */
async function selectWord(page: Page, word: string): Promise<void> {
  const at = await editor(page).evaluate((root, w) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const i = node.textContent?.indexOf(w) ?? -1;
      if (i < 0) continue;
      const range = document.createRange();
      range.setStart(node, i);
      range.setEnd(node, i + w.length);
      const r = range.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }
    throw new Error(`"${w}" is not in the document`);
  }, word);
  await page.mouse.dblclick(at.x, at.y);
}

describe('live document, two browsers', () => {
  it('co-edit, and a comment survives the deletion of the word it was anchored to', async () => {
    // Create a live document the way the upload form does.
    const seed = await fetch(`${API}/api/upload`, {
      method: 'POST',
      headers: { 'X-Primer-Csrf': '1' },
      body: (() => {
        const fd = new FormData();
        fd.append('file', new Blob(['# Live\n\nstart'], { type: 'text/markdown' }), 'live.md');
        fd.append('title', 'Live e2e');
        fd.append('mode', 'live');
        return fd;
      })(),
    });
    expect(seed.status).toBe(200);
    const { documentId } = (await seed.json()) as { documentId: string };

    const a = await open(documentId);
    const b = await open(documentId);

    // A types; B sees it. Then B types; A sees it.
    // Both type at the end of the last line ("start"): a click at the right
    // end of its paragraph, wherever the layout puts the text.
    const toLineEnd = async (page: Page) => {
      const line = editor(page).locator('p').last();
      const box = (await line.boundingBox())!;
      await line.click({ position: { x: box.width - 2, y: box.height / 2 } });
    };
    await toLineEnd(a.page);
    await a.page.keyboard.type(' Hello brave world');
    await expect.poll(() => text(b.page), { timeout: 15_000 }).toContain('Hello brave world');
    await toLineEnd(b.page);
    await b.page.keyboard.type(' and more');
    await expect.poll(() => text(a.page), { timeout: 15_000 }).toContain('Hello brave world and more');

    // A comments on "brave".
    await selectWord(a.page, 'brave');
    await a.page.getByRole('button', { name: /add comment/i }).click();
    await a.page.locator('.bn-comment-editor [contenteditable="true"], .bn-comment-editor .bn-editor').first().fill('Why brave?');
    await a.page.keyboard.press('Enter');
    await a.page.getByRole('button', { name: 'Comments' }).click();
    await a.page.locator('[data-comments-panel] [data-thread-id]').waitFor();
    expect(await a.page.locator('.primer-comment').first().textContent()).toBe('brave');

    // B deletes the word. A's highlight goes; the thread stays, marked as orphaned.
    await selectWord(b.page, 'brave');
    await b.page.keyboard.press('Backspace');
    await expect.poll(() => text(a.page), { timeout: 15_000 }).not.toContain('brave');
    await a.page.locator('[data-comments-panel] [data-thread-id][data-orphaned]').waitFor({ timeout: 15_000 });
    expect(await a.page.locator('.primer-comment').count()).toBe(0);
    expect(await a.page.locator('[data-comments-panel] [data-thread-id]').count()).toBe(1);

    // A reader (comment access only) can't type, but can comment on a selection.
    const c = await open(documentId, 'mock-user-2');
    await expect.poll(() => text(c.page), { timeout: 15_000 }).toContain('Hello world and more');
    expect(await editor(c.page).getAttribute('contenteditable')).toBe('false');
    await selectWord(c.page, 'world');
    await c.page.getByRole('button', { name: /add comment/i }).click();
    await c.page.locator('.bn-comment-editor [contenteditable="true"], .bn-comment-editor .bn-editor').first().fill('A reader asks');
    await c.page.keyboard.press('Enter');
    await c.page.getByRole('button', { name: 'Comments' }).click();
    await expect.poll(() => c.page.locator('[data-comments-panel] [data-thread-id]').count(), { timeout: 15_000 }).toBe(2);
    await c.context.close();

    await a.context.close();
    await b.context.close();
  });
});
