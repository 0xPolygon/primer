import { z } from 'zod';

/**
 * The body of `POST /api/folders` and `PATCH /api/folders/:folderId`. The
 * name is trimmed first and must then be 1 to 60 characters, so a name padded
 * with spaces is accepted and stored without them. Unknown keys are stripped.
 */
export const FolderNameRequest = z.object({
  name: z.string().trim().min(1).max(60)
});

export type FolderNameRequest = z.infer<typeof FolderNameRequest>;

/**
 * The body of `PUT /api/documents/:docId/folder`: the caller's folder to file
 * the document in, or `null` to take it out of its folder. `folderId` is
 * required; an absent key is refused, not read as `null`.
 */
export const SetDocumentFolderRequest = z.object({
  folderId: z.string().nullable()
});

export type SetDocumentFolderRequest = z.infer<typeof SetDocumentFolderRequest>;
