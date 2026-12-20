import { useState } from 'react';

import type {
  ApiTokenScope,
  ApiTokenSummary,
  AuthorizationSummary,
  ConsentScope,
  CreateTokenRequest,
  CreateTokenResponse,
  ServiceAccountSummary,
} from '@polygonlabs/primer-api-types';

import {
  API_TOKEN_SCOPES,
  API_TOKEN_SCOPE_DESCRIPTIONS,
  CONSENT_SCOPES,
  CONSENT_SCOPE_DESCRIPTIONS,
  DEFAULT_CONSENT,
  describeScopes,
  FULL_ACCESS,
  isApiTokenScope,
} from '@polygonlabs/primer-api-types';

import {
  MAX_SERVICE_ACCOUNT_NAME_LENGTH,
  describeCreateServiceAccountError,
  serviceAccountNameProblem,
} from '../lib/serviceAccounts.ts';
import { useMe } from '../queries/me.ts';
import {
  useAuthorizations,
  useCreateServiceAccount,
  useCreateServiceAccountToken,
  useCreateToken,
  useRevokeAuthorization,
  useRevokeServiceAccountToken,
  useServiceAccounts,
  useUpdateAuthorization,
} from '../queries/tokens.ts';

const MAX_NAME_LENGTH = 100;

function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

function formatLastUsed(iso: string | null): string {
  return iso ? formatDateTime(iso) : 'Never';
}

function formatExpires(iso: string | null): string {
  return iso ? formatDateTime(iso) : 'Never';
}

const CHIP = 'rounded bg-neutral-100 px-2 py-0.5 text-xs text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300';

/** Bundles fully held, then any fine scopes outside them; Full access when all. */
function ScopeList({ scopes }: { scopes: readonly string[] }) {
  const unlisted = scopes
    .filter((s) => !isApiTokenScope(s))
    .map((s) => (
      <span key={s} className={`${CHIP} font-mono`}>
        {s}
      </span>
    ));
  if (FULL_ACCESS.every((s) => scopes.includes(s))) {
    return (
      <span className="flex flex-wrap gap-1">
        <span
          className="rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-900 dark:bg-amber-900/40 dark:text-amber-200"
          title="Every permission, including deleting and sharing outside the organization"
        >
          Full access
        </span>
        {unlisted}
      </span>
    );
  }
  const { bundles, extra } = describeScopes(scopes.filter(isApiTokenScope));
  return (
    <span className="flex flex-wrap gap-1">
      {bundles.map((b) => (
        <span key={b} title={CONSENT_SCOPE_DESCRIPTIONS[b]} className={CHIP}>
          {b}
        </span>
      ))}
      {extra.map((s) => (
        <span key={s} title={API_TOKEN_SCOPE_DESCRIPTIONS[s]} className={`${CHIP} font-mono`}>
          {s}
        </span>
      ))}
      {unlisted}
    </span>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-neutral-500 dark:text-neutral-400">{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

const BTN =
  'shrink-0 rounded-md border px-3 py-1.5 text-sm disabled:opacity-50';
const BTN_NEUTRAL = `${BTN} border-neutral-300 bg-white text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800`;
const BTN_DANGER = `${BTN} border-red-300 bg-white text-red-700 hover:bg-red-50 dark:border-red-800 dark:bg-neutral-900 dark:text-red-400 dark:hover:bg-red-900/20`;

/**
 * A row's detail line: the key's prefix, else a hosted instance's host (its
 * registered name is the registrant's own text, so never shown beside it),
 * else the client's name when it differs from the label.
 */
export function authorizationDetail(
  a: Pick<AuthorizationSummary, 'label' | 'tokenPrefix' | 'callbackHost' | 'clientName'>,
): string | undefined {
  if (a.tokenPrefix) return `primer_pat_${a.tokenPrefix}…`;
  if (a.callbackHost) return a.callbackHost;
  return a.clientName && a.clientName !== a.label ? a.clientName : undefined;
}

function isExpired(iso: string | null): boolean {
  return iso !== null && new Date(iso).getTime() <= Date.now();
}

interface RowProps {
  label: string;
  badge: string;
  detail?: string;
  scopes: readonly string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revoking: boolean;
  /** Absent: nothing to revoke (an already revoked token). */
  onRevoke?: () => void;
  /** Absent: the row cannot be renamed. */
  onRename?: (label: string) => void;
  /** Absent: the row cannot be narrowed (OAuth grants only). */
  onNarrow?: (bundles: ConsentScope[]) => void;
  updating?: boolean;
}

/** Untick bundles to narrow a grant; widening needs the app to ask again. */
function NarrowForm(p: { held: readonly ConsentScope[]; pending?: boolean; onSave: (b: ConsentScope[]) => void; onCancel: () => void }) {
  const [kept, setKept] = useState<ReadonlySet<ConsentScope>>(new Set(p.held));
  const valid = kept.size > 0 && kept.size < p.held.length;
  return (
    <fieldset className="mt-2 space-y-1 rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
      <legend className="px-1 text-xs text-neutral-600 dark:text-neutral-400">
        Keep these permissions. To add one, reconnect the app.
      </legend>
      {p.held.map((b) => (
        <label key={b} className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1"
            checked={kept.has(b)}
            onChange={() =>
              setKept((prev) => {
                const next = new Set(prev);
                if (next.has(b)) next.delete(b);
                else next.add(b);
                return next;
              })
            }
          />
          <span>
            <span className="text-xs text-neutral-900 dark:text-neutral-100">{b}</span>
            <span className="block text-xs text-neutral-600 dark:text-neutral-400">{CONSENT_SCOPE_DESCRIPTIONS[b]}</span>
          </span>
        </label>
      ))}
      <div className="flex gap-2 pt-1">
        <button
          type="button"
          disabled={!valid || p.pending}
          onClick={() => p.onSave(p.held.filter((b) => kept.has(b)))}
          className={BTN_NEUTRAL}
        >
          Save
        </button>
        <button type="button" onClick={p.onCancel} className={BTN_NEUTRAL}>
          Cancel
        </button>
      </div>
    </fieldset>
  );
}

function AuthorizationRow(p: RowProps) {
  const [editing, setEditing] = useState(false);
  const [narrowing, setNarrowing] = useState(false);
  const [draft, setDraft] = useState(p.label);
  const expired = isExpired(p.expiresAt);
  const held = describeScopes(p.scopes.filter(isApiTokenScope)).bundles;

  function save() {
    const next = draft.trim();
    if (next && next !== p.label) p.onRename?.(next);
    setEditing(false);
  }

  return (
    <div className="rounded border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-baseline gap-2">
            {editing ? (
              <input
                autoFocus
                value={draft}
                maxLength={MAX_NAME_LENGTH}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') save();
                  if (e.key === 'Escape') setEditing(false);
                }}
                aria-label="Name"
                className="rounded-md border border-neutral-300 bg-white px-2 py-0.5 text-sm text-neutral-900 focus:border-neutral-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
              />
            ) : (
              <span className="font-medium text-neutral-900 dark:text-neutral-100">{p.label}</span>
            )}
            <span className={CHIP}>{p.badge}</span>
            {expired && (
              <span className="rounded bg-red-100 px-2 py-0.5 text-xs text-red-800 dark:bg-red-900/40 dark:text-red-300">
                Expired
              </span>
            )}
          </div>
          {p.detail && (
            <div className="font-mono text-xs text-neutral-600 dark:text-neutral-400">{p.detail}</div>
          )}
          <ScopeList scopes={p.scopes} />
          {narrowing && p.onNarrow && (
            <NarrowForm
              held={held}
              pending={p.updating}
              onSave={(b) => {
                p.onNarrow?.(b);
                setNarrowing(false);
              }}
              onCancel={() => setNarrowing(false)}
            />
          )}
          <dl className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-xs text-neutral-600 dark:text-neutral-400 sm:grid-cols-3">
            <Stat label="Created" value={formatDateTime(p.createdAt)} />
            <Stat label="Last used" value={formatLastUsed(p.lastUsedAt)} />
            <Stat label="Expires" value={formatExpires(p.expiresAt)} />
          </dl>
        </div>
        <div className="flex shrink-0 gap-2">
          {p.onRename &&
            (editing ? (
              <>
                <button type="button" onClick={save} disabled={p.updating} className={BTN_NEUTRAL}>
                  Save
                </button>
                <button type="button" onClick={() => setEditing(false)} className={BTN_NEUTRAL}>
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setDraft(p.label);
                  setEditing(true);
                }}
                className={BTN_NEUTRAL}
              >
                Rename
              </button>
            ))}
          {p.onNarrow && held.length > 1 && !narrowing && (
            <button type="button" onClick={() => setNarrowing(true)} className={BTN_NEUTRAL}>
              Limit
            </button>
          )}
          {p.onRevoke && (
            <button type="button" disabled={p.revoking} onClick={p.onRevoke} className={BTN_DANGER}>
              {p.revoking ? 'Revoking…' : 'Revoke'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

const EXPIRY_OPTIONS = [
  { value: '90d', label: '90 days', days: 90 },
  { value: '30d', label: '30 days', days: 30 },
  { value: '1y', label: '1 year', days: 365 },
  { value: 'never', label: 'Never', days: null },
] as const;

interface CreateTokenFormProps {
  placeholder: string;
  pending: boolean;
  error: Error | null;
  /** Personal keys pick bundles (or Full access); service tokens pick fine scopes. */
  mode: 'personal' | 'service';
  /** A service account's own key (personal mode): no full-access option, as for a service token. */
  isServiceAccount?: boolean;
  onCreate: (req: CreateTokenRequest) => void;
}

function CreateTokenForm({ placeholder, pending, error, mode, isServiceAccount = false, onCreate }: CreateTokenFormProps) {
  const personal = mode === 'personal';
  // Only a person's own key may be full access; a service token and a service account's key may not (D11).
  const mayBeFull = personal && !isServiceAccount;
  const [name, setName] = useState('');
  const [full, setFull] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set(personal ? DEFAULT_CONSENT : []));
  // The select shows the server's default until the person picks an expiry, and nothing is sent
  // until they do, so the server decides (90 days for a person, none for a service account, D5).
  // /api/me can answer after the form mounts, so the form cannot know which default applies.
  const [chosenExpiry, setChosenExpiry] = useState<(typeof EXPIRY_OPTIONS)[number]['value'] | null>(null);
  const expiry = chosenExpiry ?? (personal && !isServiceAccount ? '90d' : 'never');
  const options: readonly string[] = personal ? CONSENT_SCOPES : API_TOKEN_SCOPES;
  const describe = (o: string) =>
    personal ? CONSENT_SCOPE_DESCRIPTIONS[o as ConsentScope] : API_TOKEN_SCOPE_DESCRIPTIONS[o as ApiTokenScope];
  const trimmed = name.trim();
  const nameValid = trimmed.length > 0 && trimmed.length <= MAX_NAME_LENGTH;
  // Where full access is not offered, ticking every permission is full access too (the server refuses it).
  const allWhereNoFull = !mayBeFull && selected.size === options.length;
  const scopesValid = full || (selected.size > 0 && !allWhereNoFull);
  const valid = nameValid && scopesValid;

  function toggle(scope: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(scope)) next.delete(scope);
      else next.add(scope);
      return next;
    });
  }

  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid || pending) return;
        const scopes = full ? 'full' : (options.filter((o) => selected.has(o)) as ConsentScope[]);
        if (chosenExpiry === null) {
          onCreate({ name: trimmed, scopes });
        } else {
          const option = EXPIRY_OPTIONS.find((o) => o.value === chosenExpiry);
          if (!option) return;
          const days = option.days;
          onCreate({
            name: trimmed,
            scopes,
            expiresAt: days === null ? null : new Date(Date.now() + days * 86_400_000).toISOString(),
          });
        }
        setName('');
      }}
    >
      <div className="flex flex-wrap gap-2">
        <input
          type="text"
          value={name}
          maxLength={MAX_NAME_LENGTH}
          onChange={(e) => setName(e.target.value)}
          placeholder={placeholder}
          aria-label="Name"
          className="min-w-48 flex-1 rounded-md border border-neutral-300 bg-white px-3 py-1.5 text-sm text-neutral-900 placeholder:text-neutral-500 focus:border-neutral-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:placeholder:text-neutral-400"
        />
        <select
          value={expiry}
          onChange={(e) => setChosenExpiry(e.target.value as typeof expiry)}
          aria-label="Expires"
          className="rounded-md border border-neutral-300 bg-white px-2 py-1.5 text-sm text-neutral-900 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
        >
          {EXPIRY_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.value === 'never' ? 'Never expires' : `Expires in ${o.label}`}
            </option>
          ))}
        </select>
        <button
          type="submit"
          disabled={!valid || pending}
          className="shrink-0 rounded-md bg-neutral-900 px-3 py-1.5 text-sm text-white hover:bg-neutral-700 disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300"
        >
          {pending ? 'Creating…' : 'Create key'}
        </button>
      </div>
      {mayBeFull && (
        <label className="flex items-start gap-2 text-sm text-neutral-700 dark:text-neutral-300">
          <input type="checkbox" role="switch" className="mt-1" checked={full} onChange={(e) => setFull(e.target.checked)} />
          <span>
            Full access
            <span className="block text-xs text-neutral-600 dark:text-neutral-400">
              Every permission, including deleting documents and sharing them outside the organization.
            </span>
          </span>
        </label>
      )}
      {!full && (
        <fieldset className="space-y-1 rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
          <legend className="px-1 text-xs text-neutral-600 dark:text-neutral-400">Permissions</legend>
          {options.map((o) => (
            <label key={o} className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={selected.has(o)} onChange={() => toggle(o)} />
              <span>
                <span className={`${personal ? '' : 'font-mono '}text-xs text-neutral-900 dark:text-neutral-100`}>{o}</span>
                <span className="block text-xs text-neutral-600 dark:text-neutral-400">{describe(o)}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {name.length > 0 && !nameValid && (
        <p className="text-xs text-red-600 dark:text-red-400">Name must be 1–{MAX_NAME_LENGTH} characters.</p>
      )}
      {nameValid && !scopesValid && (
        <p className="text-xs text-neutral-600 dark:text-neutral-400">
          {allWhereNoFull ? 'A service account cannot hold every permission: leave at least one out.' : 'Select at least one permission.'}
        </p>
      )}
      {error && <p className="text-xs text-red-600 dark:text-red-400">Create failed — {error.message}</p>}
    </form>
  );
}

interface SecretRevealProps {
  created: CreateTokenResponse;
  onDismiss: () => void;
}

/**
 * Shows the plaintext token exactly once after creation. The secret lives
 * only in component state — never in the query cache.
 */
function SecretReveal({ created, onDismiss }: SecretRevealProps) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(created.token);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable (permissions) — the user can still select the text.
    }
  }

  return (
    <div className="rounded border border-amber-300 bg-amber-50 p-4 dark:border-amber-700 dark:bg-amber-900/20">
      <div className="mb-2 text-sm font-medium text-amber-900 dark:text-amber-200">
        Key "{created.summary.name}" created — copy it now. It will not be shown again.
      </div>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 select-all break-all rounded bg-white px-2 py-1.5 font-mono text-xs text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100">
          {created.token}
        </code>
        <button
          type="button"
          onClick={copy}
          className="shrink-0 rounded-md border border-amber-400 bg-white px-3 py-1.5 text-sm text-amber-900 hover:bg-amber-100 dark:border-amber-600 dark:bg-neutral-900 dark:text-amber-200 dark:hover:bg-amber-900/40"
        >
          {copied ? 'Copied!' : 'Copy'}
        </button>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        className="mt-2 text-xs text-amber-800 underline hover:no-underline dark:text-amber-300"
      >
        I've saved it — dismiss
      </button>
    </div>
  );
}

interface CreateServiceAccountFormProps {
  pending: boolean;
  error: unknown;
  /** Call `onCreated` once the account exists; the form then clears. */
  onCreate: (name: string, onCreated: () => void) => void;
  /** The name changed: a shown error no longer applies to it. */
  onEdit: () => void;
}

function CreateServiceAccountForm({ pending, error, onCreate, onEdit }: CreateServiceAccountFormProps) {
  const [name, setName] = useState('');
  const trimmed = name.trim();
  const problem = serviceAccountNameProblem(name);
  const valid = trimmed.length > 0 && problem === null;

  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid || pending) return;
        // Keep the name on failure so the admin can fix it.
        onCreate(trimmed, () => setName(''));
      }}
    >
      <label htmlFor="service-account-name" className="block text-sm font-medium">
        New service account
      </label>
      <div className="flex gap-2">
        <input
          id="service-account-name"
          type="text"
          value={name}
          maxLength={MAX_SERVICE_ACCOUNT_NAME_LENGTH}
          onChange={(e) => {
            setName(e.target.value);
            if (error != null) onEdit();
          }}
          placeholder="Service account name, e.g. Glean"
          className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-white px-3 py-1.5 text-sm text-neutral-900 placeholder:text-neutral-400 focus:border-neutral-500 focus:outline-none dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
        />
        <button
          type="submit"
          disabled={!valid || pending}
          className="shrink-0 rounded-md bg-neutral-900 px-3 py-1.5 text-sm text-white hover:bg-neutral-700 disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300"
        >
          {pending ? 'Creating…' : 'Create service account'}
        </button>
      </div>
      <p className="text-xs text-neutral-500">
        The name labels everything the account does in Primer, so use the tool's name.
      </p>
      {problem && <p className="text-xs text-red-600 dark:text-red-400">{problem}</p>}
      {error != null && (
        <p className="text-xs text-red-600 dark:text-red-400">
          {describeCreateServiceAccountError(error)}
        </p>
      )}
    </form>
  );
}

function ServiceAccountCard({ account }: { account: ServiceAccountSummary }) {
  const create = useCreateServiceAccountToken(account.id);
  const revoke = useRevokeServiceAccountToken(account.id);
  const [createdSecret, setCreatedSecret] = useState<CreateTokenResponse | null>(null);
  const activeCount = account.tokens.filter((t) => t.revokedAt === null).length;
  const slug = account.id.replace(/^service-/, '');

  function onRevoke(token: ApiTokenSummary) {
    const confirmed = window.confirm(
      `Revoke token "${token.name}" of the ${account.name} service account? Any tool that uses it will lose access immediately.`
    );
    if (!confirmed) return;
    revoke.mutate(token.id);
  }

  return (
    <div className="space-y-3 rounded border border-neutral-200 bg-neutral-50 p-4 dark:border-neutral-800 dark:bg-neutral-950">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 className="text-base font-semibold text-neutral-900 dark:text-neutral-100">
            {account.name}
          </h3>
          <div className="font-mono text-xs text-neutral-600 dark:text-neutral-400">{account.id}</div>
        </div>
        <span className="shrink-0 text-xs text-neutral-500">
          {activeCount === 1 ? '1 active token' : `${activeCount} active tokens`}
        </span>
      </div>

      {account.canMintKeys && (
        <CreateTokenForm
          placeholder={`Token name, e.g. ${slug}-production`}
          pending={create.isPending}
          error={(create.error as Error) ?? null}
          mode="service"
          onCreate={(req) => create.mutate(req, { onSuccess: setCreatedSecret })}
        />
      )}

      {createdSecret && (
        <SecretReveal created={createdSecret} onDismiss={() => setCreatedSecret(null)} />
      )}

      {revoke.error && (
        <div className="rounded border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
          Revoke failed — {(revoke.error as Error).message}.
        </div>
      )}

      {account.tokens.length === 0 ? (
        <div className="rounded border border-dashed border-neutral-300 px-4 py-4 text-center text-sm text-neutral-500 dark:border-neutral-700">
          {account.canMintKeys
            ? `No tokens yet. Create one to connect ${account.name}.`
            : 'No tokens yet. This account makes its keys in its own session.'}
        </div>
      ) : (
        <div className="space-y-3">
          {account.tokens.map((t) => (
            <AuthorizationRow
              key={t.id}
              label={t.name}
              badge={t.revokedAt === null ? 'Active' : `Revoked ${formatDateTime(t.revokedAt)}`}
              detail={`primer_pat_${t.tokenPrefix}…`}
              scopes={t.scopes}
              createdAt={t.createdAt}
              lastUsedAt={t.lastUsedAt}
              expiresAt={t.expiresAt}
              revoking={revoke.isPending && revoke.variables === t.id}
              onRevoke={t.revokedAt === null ? () => onRevoke(t) : undefined}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** Admin-only. Render it only for admins: its query would 403 for anyone else. */
function ServiceAccountsSection() {
  const accountsQ = useServiceAccounts(true);
  const createAccount = useCreateServiceAccount();

  return (
    <section className="space-y-4 border-t border-neutral-200 pt-6 dark:border-neutral-800">
      <header>
        <h2 className="text-lg font-semibold">Service accounts</h2>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          A service account lets an AI tool or integration, such as Claude or Glean, act in
          Primer under its own name. Actions performed with its tokens are attributed to that
          account, not to you. Visible to admins only. Grant only the permissions the
          integration needs; tokens marked Full access predate permissions and should be
          replaced with a limited one.
        </p>
      </header>

      <CreateServiceAccountForm
        pending={createAccount.isPending}
        error={createAccount.error}
        onCreate={(name, onCreated) => createAccount.mutate({ name }, { onSuccess: onCreated })}
        onEdit={() => createAccount.reset()}
      />

      {accountsQ.isLoading && <div className="text-sm text-neutral-500">Loading…</div>}

      {accountsQ.error && (
        <div className="rounded border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
          Couldn't load service accounts — {(accountsQ.error as Error).message}.{' '}
          <button
            type="button"
            onClick={() => accountsQ.refetch()}
            className="underline hover:no-underline"
          >
            Retry
          </button>
        </div>
      )}

      {accountsQ.data && accountsQ.data.serviceAccounts.length === 0 && (
        <div className="rounded border border-dashed border-neutral-300 px-4 py-8 text-center text-sm text-neutral-500 dark:border-neutral-700">
          No service accounts yet. Create one for each tool, for example Claude or Glean.
        </div>
      )}

      {accountsQ.data && accountsQ.data.serviceAccounts.length > 0 && (
        <div className="space-y-4">
          {accountsQ.data.serviceAccounts.map((a) => (
            <ServiceAccountCard key={a.id} account={a} />
          ))}
        </div>
      )}
    </section>
  );
}

export function TokenSettingsPage() {
  const me = useMe();
  const q = useAuthorizations();
  const revoke = useRevokeAuthorization();
  const update = useUpdateAuthorization();
  const create = useCreateToken();
  const [createdSecret, setCreatedSecret] = useState<CreateTokenResponse | null>(null);

  const isAdmin = me.data?.isAdmin === true;

  function onRevoke(a: AuthorizationSummary) {
    const confirmed = window.confirm(
      `Revoke "${a.label}"? Anything using it will lose access immediately.`
    );
    if (!confirmed) return;
    revoke.mutate({ kind: a.kind, id: a.id });
  }

  const errorBox =
    'rounded border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300';

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <header className="border-b border-neutral-200 pb-3 dark:border-neutral-800">
        <h1 className="text-2xl font-semibold">API keys and connected apps</h1>
        <p className="text-sm text-neutral-600 dark:text-neutral-400">
          Everything that acts for you, and what it may do. Revoke anything you no longer use.
        </p>
      </header>

      <CreateTokenForm
        placeholder="Key name, e.g. claude-slack"
        pending={create.isPending}
        error={(create.error as Error) ?? null}
        mode="personal"
        isServiceAccount={me.data?.isServiceAccount === true}
        onCreate={(req) => create.mutate(req, { onSuccess: setCreatedSecret })}
      />

      {createdSecret && (
        <SecretReveal created={createdSecret} onDismiss={() => setCreatedSecret(null)} />
      )}

      {q.isLoading && <div className="text-sm text-neutral-600">Loading…</div>}

      {q.error && (
        <div className={errorBox}>
          Couldn't load keys — {(q.error as Error).message}.{' '}
          <button type="button" onClick={() => q.refetch()} className="underline hover:no-underline">
            Retry
          </button>
        </div>
      )}

      {revoke.error && <div className={errorBox}>Revoke failed — {(revoke.error as Error).message}.</div>}
      {update.error && <div className={errorBox}>Update failed — {(update.error as Error).message}.</div>}

      {q.data && q.data.authorizations.length === 0 && (
        <div className="rounded border border-dashed border-neutral-300 px-4 py-8 text-center text-sm text-neutral-600 dark:border-neutral-700">
          Nothing yet. Create a key above, or connect an app.
        </div>
      )}

      {q.data && q.data.authorizations.length > 0 && (
        <div className="space-y-3">
          {q.data.authorizations.map((a) => (
            <AuthorizationRow
              key={`${a.kind}:${a.id}`}
              label={a.label}
              badge={a.kind === 'api_key' ? 'API key' : 'Connected app'}
              detail={authorizationDetail(a)}
              scopes={a.scopes}
              createdAt={a.createdAt}
              lastUsedAt={a.lastUsedAt}
              expiresAt={a.expiresAt}
              revoking={revoke.isPending && revoke.variables?.id === a.id}
              onRevoke={() => onRevoke(a)}
              onRename={(label) => update.mutate({ kind: a.kind, id: a.id, label })}
              onNarrow={a.kind === 'oauth_grant' ? (scopes) => update.mutate({ kind: a.kind, id: a.id, scopes }) : undefined}
              updating={update.isPending}
            />
          ))}
        </div>
      )}

      {isAdmin && <ServiceAccountsSection />}
    </div>
  );
}
