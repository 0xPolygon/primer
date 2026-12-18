import { z } from 'zod';

/** Roles an owner can grant through the collaborators API. The single
 *  source for every surface (API validation, web share UI, MCP client) so a
 *  new role is added in one place rather than re-declared per consumer. */
export const COLLABORATOR_ROLES = ['commenter', 'responder', 'editor'] as const;

export const CollaboratorRole = z.enum(COLLABORATOR_ROLES);

export type CollaboratorRole = z.infer<typeof CollaboratorRole>;

export function isCollaboratorRole(v: unknown): v is CollaboratorRole {
  return CollaboratorRole.safeParse(v).success;
}

/**
 * The body of `POST /api/documents/:docId/collaborators`. `userId` is any
 * non-empty string, taken as sent (not trimmed): whether that user exists is
 * the route's check, not the schema's. Unknown keys are ignored.
 */
export const AddCollaboratorRequest = z.object({
  userId: z.string().min(1),
  role: CollaboratorRole
});

export type AddCollaboratorRequest = z.infer<typeof AddCollaboratorRequest>;

/** The body of `PATCH /api/documents/:docId/collaborators/:userId`. */
export const UpdateCollaboratorRequest = z.object({
  role: CollaboratorRole
});

export type UpdateCollaboratorRequest = z.infer<typeof UpdateCollaboratorRequest>;
