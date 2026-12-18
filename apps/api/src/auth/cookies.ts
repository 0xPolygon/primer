export interface CookieOpts {
  maxAge?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'lax' | 'strict' | 'none';
  path?: string;
}

/** The session cookie's options. Secure when COOKIE_SECURE=true or AUTH_BASE_URL is https
 *  (decoupled from NODE_ENV, so an HTTPS deploy without it keeps the flag). */
export function sessionCookieOpts(maxAgeSec: number): CookieOpts {
  const secure = process.env.COOKIE_SECURE === 'true' || (process.env.AUTH_BASE_URL ?? '').startsWith('https://');
  return { maxAge: Math.max(0, Math.floor(maxAgeSec)), httpOnly: true, secure, sameSite: 'lax', path: '/' };
}

export function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  const parts = header.split(/;\s*/);
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k !== name) continue;
    const v = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  }
  return null;
}

export function serializeCookie(name: string, value: string, opts: CookieOpts): string {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${opts.maxAge}`);
  if (opts.path) parts.push(`Path=${opts.path}`);
  if (opts.httpOnly) parts.push('HttpOnly');
  if (opts.secure) parts.push('Secure');
  if (opts.sameSite) {
    const v = opts.sameSite.charAt(0).toUpperCase() + opts.sameSite.slice(1);
    parts.push(`SameSite=${v}`);
  }
  return parts.join('; ');
}
