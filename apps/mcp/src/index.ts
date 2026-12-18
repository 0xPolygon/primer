/**
 * `@polygonlabs/primer-mcp` entrypoint.
 *
 * Two modes:
 *   1. `primer-mcp login` (argv[2] === 'login') — interactive CLI sign-in.
 *      Opens the browser on Primer's consent page (and prints the URL),
 *      waits for the loopback redirect, stores the token, exits.
 *   2. Default (no subcommand) — boots the stdio MCP server with the full
 *      tool surface (`primer_login`, `primer_login_status`, `primer_whoami`, …).
 *
 * Both modes share the same token store (`tokenStore.ts`).
 *
 * Why exit-before-construct for the CLI: the MCP transport uses stdio for
 * the JSON-RPC protocol. If we constructed the McpServer in CLI mode, any
 * stdout we emitted ("Logged in.") would be parsed as a frame. The CLI
 * path returns from `main` before we ever touch the server.
 *
 * Why we never print the token: the token is written to the store and the
 * user is told they're logged in. Pasting the bare token into a terminal
 * makes it land in shell history and CI logs.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { PrimerApiError, PrimerClient } from './client.ts';
import { openBrowser, resolveFreshToken, startLogin } from './login.ts';
import { clearToken, loadToken, resolveToken, saveToken } from './tokenStore.ts';
import { registerTools } from './tools.ts';

function requireBaseUrl(): string {
  const url = process.env.PRIMER_API_URL;
  if (!url || url.length === 0) {
    process.stderr.write('PRIMER_API_URL is required.\n');
    process.exit(1);
  }
  return url;
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

async function runCliLogin(baseUrl: string): Promise<never> {
  let login;
  try {
    login = await startLogin({ baseUrl });
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
  process.stdout.write(`Opening your browser to sign in to Primer. If it does not open, visit:\n  ${login.url}\n`);
  openBrowser(login.url);

  const outcome = await login.outcome;
  if (outcome.status === 'approved') {
    await saveToken({ baseUrl, kind: 'oauth', ...outcome.tokens });
    process.stdout.write('Logged in.\n');
    process.exit(0);
  }
  if (outcome.status === 'denied') fail('Access denied.');
  if (outcome.status === 'expired') fail('Login expired. Please run primer-mcp login again.');
  fail(outcome.message);
}

async function runMcpServer(baseUrl: string): Promise<void> {
  // Resolves a token on every tool invocation. The token can change between
  // calls (in-agent `primer_login_status` writes the store mid-session) and
  // we don't want to bake a stale `null` into a long-lived client.
  async function clientBuilder(): Promise<PrimerClient | null> {
    const token = await resolveFreshToken({ env: process.env, baseUrl });
    if (!token) return null;
    return new PrimerClient({ baseUrl, token });
  }

  const server = new McpServer({ name: 'primer', version: '0.0.0' });
  registerTools(server, {
    baseUrl,
    clientBuilder,
    store: {
      saveToken: (opts) => saveToken(opts),
      loadToken: (url) => loadToken(url),
      clearToken: (url) => clearToken(url),
      resolveToken: (url) => resolveToken({ env: process.env, baseUrl: url }),
    },
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

async function main(): Promise<void> {
  const baseUrl = requireBaseUrl();

  if (process.argv[2] === 'login') {
    await runCliLogin(baseUrl);
    return; // unreachable — runCliLogin always exits
  }

  await runMcpServer(baseUrl);
}

main().catch((err) => {
  // Last-resort handler. The CLI path handles its own errors and exits;
  // anything reaching here is a server boot failure (transport, registration).
  const message =
    err instanceof PrimerApiError
      ? `${err.code}: ${err.message}`
      : err instanceof Error
        ? err.message
        : String(err);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
