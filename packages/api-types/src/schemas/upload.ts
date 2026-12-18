import { z } from 'zod';

/**
 * The multipart form `POST /api/upload` reads, after the server has parsed the
 * body into fields. It is lenient on purpose, matching what the route has
 * always accepted: a field of the wrong kind is treated as absent instead of
 * refused, so the route's own checks (a missing file, a blank or overlong
 * title) still answer with their specific error codes. Only `visibility` can
 * fail the parse, because the route refuses any value other than `org` or
 * `private`.
 *
 * - `file`: a file part; anything else (a plain text field) counts as no file.
 * - `title`: a text field; a missing or file-valued field reads as `''`.
 * - `description`: a text field; a missing or file-valued field reads as absent.
 *
 * Length limits and trimming are not here: the route applies them after its
 * scope check, and they answer with their own codes.
 */
export const UploadForm = z.object({
  // A predicate rather than z.instanceof(File), so `File` is looked up only
  // when a form is parsed, not when this package is imported.
  file: z
    .custom<File>((value) => value instanceof File)
    .optional()
    .catch(undefined),
  title: z.string().catch(''),
  description: z.string().optional().catch(undefined),
  visibility: z.enum(['org', 'private']).optional()
});

export type UploadForm = z.infer<typeof UploadForm>;
