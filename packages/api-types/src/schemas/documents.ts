import { z } from 'zod';

/**
 * A version note as the API stores it: trimmed, at most 500 characters, and a
 * note that is empty after trimming is no note (`null`). Shared by the note
 * edit and the new-version form, which apply the same rule.
 */
export const VersionNote = z
  .string()
  .trim()
  .max(500)
  .transform((note) => (note.length === 0 ? null : note));

/**
 * The body of `PATCH /api/documents/:docId`. Every field is optional, but at
 * least one must be present. A title is trimmed and must then be 1 to 200
 * characters; a description is trimmed, at most 2000 characters, and an empty
 * one clears it, as `null` does. Unknown keys are ignored.
 */
export const DocumentPatchRequest = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    description: z
      .string()
      .trim()
      .max(2000)
      .transform((description) => (description.length === 0 ? null : description))
      .nullable()
      .optional(),
    visibility: z.enum(['org', 'private']).optional()
  })
  .refine(
    (patch) => patch.title !== undefined || patch.description !== undefined || patch.visibility !== undefined
  );

export type DocumentPatchRequest = z.infer<typeof DocumentPatchRequest>;

/**
 * The body of `PATCH /api/versions/:versionId`. `versionNote` is required, as
 * a string or `null`; a missing key is a refusal of its own, distinct from a
 * note of the wrong type, so the key is checked for presence before its value
 * is parsed.
 */
export const VersionPatchRequest = z.object({
  versionNote: z
    .unknown()
    .refine((note) => note !== undefined)
    .pipe(VersionNote.nullable())
});

export type VersionPatchRequest = z.infer<typeof VersionPatchRequest>;

/**
 * The multipart form of `POST /api/documents/:docId/versions`, as it is read
 * before the upload checks run. A `file` field that is not a file, and a
 * `versionNote` field that is not a string, are treated as absent rather than
 * refused: the upload checks then answer for a missing file, and a missing
 * note is no note. The note's own rule (`VersionNote`) is applied later, after
 * the file has been checked, so a request with a bad file and a bad note is
 * answered for the file.
 */
export const AddVersionForm = z.object({
  file: z
    .custom<File>((value) => value instanceof File)
    .optional()
    .catch(undefined),
  versionNote: z.string().optional().catch(undefined)
});

export type AddVersionForm = z.infer<typeof AddVersionForm>;
