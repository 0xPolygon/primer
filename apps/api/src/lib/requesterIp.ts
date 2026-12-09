import type { Context } from 'hono';

/**
 * The requester's IP: the LAST non-empty x-forwarded-for entry (our proxy's
 * direct client), else the socket address (@hono/node-server exposes the
 * IncomingMessage as c.env.incoming).
 */
export function extractRequesterIp(c: Context): string | null {
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const parts = xff
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  return incoming?.socket?.remoteAddress ?? null;
}
