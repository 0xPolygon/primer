import type { CollaboratorRole } from '@polygonlabs/primer-api-types';

export function formatSharedWith(
  collabs: Array<{ userId: string; displayName: string }>,
  meId: string,
): string | null {
  const inList = collabs.some((c) => c.userId === meId);
  if (!inList) return null;
  const others = collabs.filter((c) => c.userId !== meId).map((c) => c.displayName);
  if (others.length === 0) return null;
  if (others.length === 1) return `Shared with ${others[0]}`;
  if (others.length === 2) return `Shared with ${others[0]} and ${others[1]}`;
  const extra = others.length - 2;
  const noun = extra === 1 ? 'other' : 'others';
  return `Shared with ${others[0]}, ${others[1]} and ${extra} ${noun}`;
}

export interface RoleOption {
  value: CollaboratorRole;
  label: string;
  disabled: boolean;
  tooltip?: string;
}

/** The server may send a visibility this build does not list. It is shown by name and never gets the
 *  organisation-wide look: null for the two known values, the raw value otherwise. */
export function unlistedVisibility(visibility: string): string | null {
  return visibility === 'org' || visibility === 'private' ? null : visibility;
}

export function roleOptions(visibility: string): RoleOption[] {
  const commenterDisabled = visibility !== 'private';
  return [
    {
      value: 'commenter',
      label: 'Commenter',
      disabled: commenterDisabled,
      ...(commenterDisabled
        ? {
            tooltip:
              'Commenter is only meaningful under private visibility — everyone in the org can already read and comment on public docs.',
          }
        : {}),
    },
    {
      value: 'responder',
      label: 'Responder',
      disabled: false,
      tooltip:
        "Can read, comment and respond through the document's interactive features. Cannot publish versions or rename.",
    },
    { value: 'editor', label: 'Editor', disabled: false },
  ];
}
