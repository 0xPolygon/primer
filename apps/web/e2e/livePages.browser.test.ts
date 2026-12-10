// Two browsers edit the same paragraph of a live HTML page and both see it,
// while the page's script-driven button still works and can't be edited
// (chunk 3, Lane 3B test 2).
//
// Needs, running before this starts:
//   - Postgres, migrated, at DATABASE_URL (default: docker-compose.yml's primer db)
//   - y/hub with Redis (docker compose), at YHUB_PORT (default 4400) on
//     localhost, asking this test's API for permissions:
//     PRIMER_INTERNAL_URL=http://host.docker.internal:$PRIMER_API_PORT
//   - Google Chrome installed (launched through playwright-core)
// The test starts the Primer API (AUTH_MODE=mock) and the web dev server
// itself, on PRIMER_API_PORT (default 3000) and PRIMER_WEB_PORT (default 5174).
// Browsers reach y/hub through the dev server's /hub/ proxy, as in
// production.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://primer:primer_local_dev@localhost:5432/primer';
const YHUB_PORT = process.env.YHUB_PORT ?? '4400';
const API_PORT = process.env.PRIMER_API_PORT ?? '3000';
const WEB_PORT = process.env.PRIMER_WEB_PORT ?? '5174';
const API = `http://localhost:${API_PORT}`;
const WEB = `http://localhost:${WEB_PORT}`;
const repo = resolve(import.meta.dirname, '../../..');

const children: ChildProcess[] = [];
let browser: Browser;

function start(cmd: string, args: string[], cwd: string, env: Record<string, string>): void {
  children.push(spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: 'ignore' }));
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
    PORT: API_PORT,
    STORAGE_ROOT: mkdtempSync(join(tmpdir(), 'primer-e2e-')),
    LOG_LEVEL: 'warn',
    YHUB_URL: `http://127.0.0.1:${YHUB_PORT}`,
    // The live socket address it hands browsers: the dev server's /hub/ proxy.
    AUTH_BASE_URL: WEB,
    PRIMER_INTERNAL_SECRET: process.env.PRIMER_INTERNAL_SECRET ?? 'primer_local_internal_secret',
  });
  start('pnpm', ['exec', 'vite', '--port', WEB_PORT, '--strictPort'], join(repo, 'apps/web'), {
    PRIMER_API_PORT: API_PORT,
    YHUB_PORT,
  });
  await Promise.all([waitFor(`${API}/api/health`), waitFor(`${WEB}/`)]);
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});

afterAll(async () => {
  await browser?.close();
  for (const child of children) child.kill('SIGTERM');
});

const PAGE = `<!doctype html><html><head><title>Live page</title></head><body>
<h1>Quarterly report</h1>
<p id="para">Hello page</p>
<button id="btn" onclick="this.textContent = 'Clicked ' + (window.clicks = (window.clicks || 0) + 1)">Add one</button>
</body></html>`;

async function open(docId: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: WEB });
  // y/hub admits a browser by its session cookie: the mock persona's here.
  await context.addCookies([{ name: 'primer_mock_user', value: 'mock-user-1', url: WEB }]);
  const page = await context.newPage();
  await page.goto(`/d/${docId}`);
  await page.locator('[data-live-page] iframe').waitFor();
  // The page has reported its elements once its paragraph is clickable text.
  await page.frameLocator('[data-live-page] iframe').locator('#para[data-pid]').waitFor();
  return { context, page };
}

const frame = (page: Page) => page.frameLocator('[data-live-page] iframe');
const editor = (page: Page) => page.locator('[data-page-editor] textarea');

async function appendTo(page: Page, text: string): Promise<void> {
  // Retries until the host has the page's elements (the click is dropped before).
  await expect
    .poll(async () => {
      await frame(page).locator('#para').click();
      return editor(page).count();
    }, { timeout: 15_000 })
    .toBe(1);
  // The editor opens with the caret at the end of the text.
  await editor(page).pressSequentially(text);
  await page.keyboard.press('Escape');
  await expect.poll(() => editor(page).count()).toBe(0);
}

describe('live HTML page, two browsers', () => {
  it('both edit one paragraph and see each other, and the script-driven button works and stays uneditable', async () => {
    const fd = new FormData();
    fd.append('file', new Blob([PAGE], { type: 'text/html' }), 'page.html');
    fd.append('title', 'Live page e2e');
    fd.append('mode', 'live');
    const seed = await fetch(`${API}/api/upload`, { method: 'POST', headers: { 'X-Primer-Csrf': '1' }, body: fd });
    expect(seed.status).toBe(200);
    const { documentId } = (await seed.json()) as { documentId: string };

    const a = await open(documentId);
    const b = await open(documentId);
    const para = (p: Page) => frame(p).locator('#para').innerText();

    await appendTo(a.page, ' edited by A');
    await expect.poll(() => para(b.page), { timeout: 15_000 }).toBe('Hello page edited by A');
    await appendTo(b.page, ' and B');
    await expect.poll(() => para(a.page), { timeout: 15_000 }).toBe('Hello page edited by A and B');

    // The button was never stamped, its own script still runs, and clicking it opens no editor.
    const button = frame(a.page).locator('#btn');
    expect(await button.getAttribute('data-pid')).toBeNull();
    await button.click();
    await expect.poll(() => button.innerText()).toBe('Clicked 1');
    await button.click();
    await expect.poll(() => button.innerText()).toBe('Clicked 2');
    expect(await editor(a.page).count()).toBe(0);
    // The edited text is untouched by the button's script.
    expect(await para(a.page)).toBe('Hello page edited by A and B');

    await a.context.close();
    await b.context.close();
  });
});
