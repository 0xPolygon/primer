import type { ProvenanceDTO } from '@polygonlabs/primer-api-types';

/** The authorization and agent a comment was written through, or null for a
 *  session (or a row from before this was recorded). */
export function authorVia(via: ProvenanceDTO | null | undefined): string | null {
  if (!via) return null;
  const parts: string[] = [];
  if (via.kind === 'api_key' || via.kind === 'oauth_grant') {
    parts.push(`via ${via.label || (via.kind === 'api_key' ? 'an API key' : 'an app')}`);
  }
  if (via.agent) parts.push(`agent ${via.agent.label}`);
  return parts.length > 0 ? parts.join(', ') : null;
}

/**
 * The principal first, in full; the authorization and agent labels after it
 * as secondary text, which is what gives way when space runs out (D9).
 */
export function AuthorName({
  name,
  via,
  className,
}: {
  name: string;
  via: ProvenanceDTO | null | undefined;
  className: string;
}) {
  const secondary = authorVia(via);
  return (
    <span className="flex min-w-0 items-baseline gap-1">
      <span data-principal className={`max-w-full shrink-0 break-words font-semibold ${className}`}>
        {name}
      </span>
      {secondary && (
        <span data-via className="min-w-0 truncate text-neutral-400 dark:text-neutral-500" title={secondary}>
          {secondary}
        </span>
      )}
    </span>
  );
}
