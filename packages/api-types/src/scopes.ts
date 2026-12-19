/**
 * The single scope table. Every credential other than a browser session (API
 * keys, OAuth grants) carries an explicit list of fine scopes; routes and MCP
 * tools each need one. A scope only narrows what the principal's own access
 * allows; it never grants access the principal doesn't have.
 *
 * People consent to bundles (`CONSENT_SCOPES`); the server stores and checks
 * the fine scopes each bundle stands for.
 */
export const API_TOKEN_SCOPES = [
  'documents:read',
  'documents:write',
  'comments:write',
  'events:write',
  'collaborators:manage',
  'users:read',
  'documents:publish',
  'documents:create_org',
  'documents:share_external',
  'documents:delete',
  'folders:write',
] as const;

export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];

export const API_TOKEN_SCOPE_DESCRIPTIONS: Record<ApiTokenScope, string> = {
  'documents:read': 'Read documents, versions, content, comments, and events',
  'documents:write':
    'Create documents, upload versions, edit titles, descriptions, and version notes, and make documents private, where your role on the document allows it',
  'comments:write': 'Create, edit, resolve, and delete comments where your role on the document allows it',
  'events:write':
    'Write structured document events where your role on the document allows it (the owner, an editor or a responder)',
  'collaborators:manage':
    'Change who can access documents you own: list, add, change, and remove collaborators',
  'users:read': 'Look up and search users',
  'documents:publish': 'Make documents visible to everyone in the organization, at creation or later',
  'documents:create_org': 'Create documents visible to everyone in the organization',
  'documents:share_external': 'Share documents with people outside the organization',
  'documents:delete': 'Delete and restore documents you own',
  'folders:write': 'Create, rename and delete your folders, and file documents in them',
};

export function isApiTokenScope(value: unknown): value is ApiTokenScope {
  return typeof value === 'string' && (API_TOKEN_SCOPES as readonly string[]).includes(value);
}

export const CONSENT_SCOPES = ['read', 'write', 'share', 'share_external', 'delete'] as const;

export type ConsentScope = (typeof CONSENT_SCOPES)[number];

/** Each bundle's fine scopes. The bundles partition API_TOKEN_SCOPES. */
export const SCOPE_BUNDLES: Record<ConsentScope, readonly ApiTokenScope[]> = {
  read: ['documents:read', 'users:read'],
  write: ['documents:write', 'comments:write', 'events:write', 'folders:write'],
  share: ['collaborators:manage', 'documents:publish', 'documents:create_org'],
  share_external: ['documents:share_external'],
  delete: ['documents:delete'],
};

export const CONSENT_SCOPE_DESCRIPTIONS: Record<ConsentScope, string> = {
  read: 'Read documents, comments, events, and people',
  write: 'Create documents and versions, comment, write events, and organise folders',
  share: 'Manage collaborators and make documents visible to the organization',
  share_external: 'Share documents outside the organization',
  delete: 'Delete and restore documents',
};

export function isConsentScope(value: unknown): value is ConsentScope {
  return typeof value === 'string' && (CONSENT_SCOPES as readonly string[]).includes(value);
}

/** What the consent page ticks by default. */
export const DEFAULT_CONSENT: readonly ConsentScope[] = ['read', 'write', 'share'];

/** The scope the claude.ai connector (and every pre-bundle client) asks for;
 *  it stands for DEFAULT_CONSENT. */
export const LEGACY_OAUTH_SCOPE = 'primer';

/** Every fine scope (all five bundles): the "Full access" switch. */
export const FULL_ACCESS: readonly ApiTokenScope[] = API_TOKEN_SCOPES;

/** Whether `scopes` add up to full access, however they were named ('full',
 *  all five bundles, or fine scopes). */
export function isFullAccess(scopes: readonly string[]): boolean {
  return FULL_ACCESS.every((s) => scopes.includes(s));
}

/** Fine scopes in canonical (API_TOKEN_SCOPES) order, deduplicated. */
export function canonicalScopes(scopes: Iterable<ApiTokenScope>): ApiTokenScope[] {
  const set = new Set(scopes);
  return API_TOKEN_SCOPES.filter((s) => set.has(s));
}

/** Expands bundles to fine scopes. */
export function expandBundles(bundles: Iterable<ConsentScope>): ApiTokenScope[] {
  return canonicalScopes([...bundles].flatMap((b) => SCOPE_BUNDLES[b]));
}

/**
 * Expands an OAuth `scope` parameter (space-separated bundle names, or
 * `primer`) to fine scopes. Null when it names anything else or nothing.
 */
export function expandConsent(wire: string): ApiTokenScope[] | null {
  const names = wire.split(/\s+/).filter((s) => s.length > 0);
  if (names.length === 0) return null;
  const bundles: ConsentScope[] = [];
  for (const name of names) {
    if (name === LEGACY_OAUTH_SCOPE) bundles.push(...DEFAULT_CONSENT);
    else if (isConsentScope(name)) bundles.push(name);
    else return null;
  }
  return expandBundles(bundles);
}

/** The bundles fully held, and any fine scopes outside them. */
export function describeScopes(fine: readonly ApiTokenScope[]): { bundles: ConsentScope[]; extra: ApiTokenScope[] } {
  const held = new Set(fine);
  const bundles = CONSENT_SCOPES.filter((b) => SCOPE_BUNDLES[b].every((s) => held.has(s)));
  const covered = new Set(bundles.flatMap((b) => SCOPE_BUNDLES[b]));
  return { bundles, extra: canonicalScopes(fine.filter((s) => !covered.has(s))) };
}

/** The bundle a fine scope belongs to. */
export function bundleOf(fine: ApiTokenScope): ConsentScope {
  const bundle = CONSENT_SCOPES.find((b) => SCOPE_BUNDLES[b].includes(fine));
  if (!bundle) throw new Error(`scope ${fine} belongs to no bundle`);
  return bundle;
}
