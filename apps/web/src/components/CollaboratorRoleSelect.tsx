import type { CollaboratorRole } from '@polygonlabs/primer-api-types';

import { isCollaboratorRole } from '@polygonlabs/primer-api-types';

import type { RoleOption } from '../lib/share.ts';

interface Props {
  role: string;
  options: RoleOption[];
  onChange: (next: CollaboratorRole) => void;
}

/** A role this build does not list gets its own disabled option, so the select shows
 *  the raw role instead of the first option ("Commenter"). */
export function CollaboratorRoleSelect({ role, options, onChange }: Props) {
  return (
    <select
      value={role}
      onChange={(e) => {
        const next = e.target.value;
        if (isCollaboratorRole(next)) onChange(next);
      }}
      className="rounded border border-neutral-300 px-2 py-1 text-xs dark:border-neutral-700 dark:bg-neutral-950"
    >
      {!isCollaboratorRole(role) && (
        <option value={role} disabled>
          {role}
        </option>
      )}
      {options.map((o) => (
        <option
          key={o.value}
          value={o.value}
          disabled={o.disabled && o.value !== role}
          title={o.tooltip}
        >
          {o.label}
          {o.disabled && o.value !== role ? ' (private only)' : ''}
        </option>
      ))}
    </select>
  );
}
