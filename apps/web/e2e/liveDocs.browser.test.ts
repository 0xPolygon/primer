// Two browsers co-edit one live document, and a comment anchored to a word
// survives that word's deletion (chunk 2, Lane B test 2).
//
// Needs, running before this starts:
//   - Postgres, migrated, at DATABASE_URL (default: docker-compose.yml's primer db)
//   - y/hub with Redis and Postgres, at YHUB_URL (default http://localhost:4400),
//     allowing every caller (its demo auth, or Lane A's compose with test auth)
//   - Google Chrome installed (launched through playwright-core)
// The test starts the Primer API (AUTH_MODE=mock, port 3000) and the web dev
// server (port 5174) itself. It answers GET /api/documents/:id/live in the
// browser (page.route) with the y/hub address, so it also runs before the
// API serves that route.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const YHUB_URL = process.env.YHUB_URL ?? 'http://localhost:4400';
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://primer:primer_local_dev@localhost:5432/primer';
const WEB = 'http://localhost:5174';
const API = 'http://localhost:3000';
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
    PORT: '3000',
    STORAGE_ROOT: mkdtempSync(join(tmpdir(), 'primer-e2e-')),
    LOG_LEVEL: 'warn',
  });
  start('pnpm', ['exec', 'vite', '--port', '5174', '--strictPort'], join(repo, 'apps/web'), {});
  await Promise.all([waitFor(`${API}/api/health`), waitFor(`${WEB}/`)]);
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});

afterAll(async () => {
  await browser?.close();
  for (const child of children) child.kill('SIGTERM');
});

async function open(docId: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: WEB });
  // The live address: y/hub itself, under this document's room.
  await context.route('**/api/documents/*/live', (route) => {
    const id = new URL(route.request().url()).pathname.split('/')[3];
    return route.fulfill({
      json: { wsUrl: YHUB_URL.replace(/^http/, 'ws') + '/api/ws/v1', room: `primer/${id}`, historyUrl: `${YHUB_URL}/api` },
    });
  });
  const page = await context.newPage();
  await page.goto(`/d/${docId}`);
  await editor(page).waitFor();
  return { context, page };
}

const editor = (page: Page) => page.locator('[data-live-editor] .bn-editor').first(); // the document; comment composers come after it
/** The document's text, without the other person's cursor label or line breaks around it. */
const text = async (page: Page) =>
  (await editor(page).innerText()).replace(/Mock User/g, '').replace(/[\s\u2060]+/g, ' ').trim();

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
    await editor(a.page).click();
    await a.page.keyboard.type('Hello brave world');
    await expect.poll(() => text(b.page), { timeout: 15_000 }).toContain('Hello brave world');
    await editor(b.page).click();
    await b.page.keyboard.press('Control+End');
    await b.page.keyboard.type(' and more');
    await expect.poll(() => text(a.page), { timeout: 15_000 }).toContain('Hello brave world and more');

    // A comments on "brave".
    await a.page.getByText('brave', { exact: false }).first().dblclick();
    await a.page.getByRole('button', { name: /add comment/i }).click();
    await a.page.locator('.bn-comment-editor [contenteditable="true"], .bn-comment-editor .bn-editor').first().fill('Why brave?');
    await a.page.keyboard.press('Enter');
    await a.page.getByRole('button', { name: 'Comments' }).click();
    await a.page.locator('[data-comments-panel] [data-thread-id]').waitFor();
    expect(await a.page.locator('.primer-comment').first().textContent()).toBe('brave');

    // B deletes the word. A's highlight goes; the thread stays, marked as orphaned.
    await b.page.getByText('brave', { exact: false }).first().dblclick();
    await b.page.keyboard.press('Backspace');
    await expect.poll(() => text(a.page), { timeout: 15_000 }).not.toContain('brave');
    await a.page.locator('[data-comments-panel] [data-thread-id][data-orphaned]').waitFor({ timeout: 15_000 });
    expect(await a.page.locator('.primer-comment').count()).toBe(0);
    expect(await a.page.locator('[data-comments-panel] [data-thread-id]').count()).toBe(1);

    await a.context.close();
    await b.context.close();
  });
});
