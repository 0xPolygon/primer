import { z } from 'zod';

import type { AnchorData } from '../index.js';

import { isElementPathAnchor, isTextRangeAnchor } from '../anchors.js';

/** The longest comment body the API accepts, counted after trimming. */
export const MAX_COMMENT_BODY_LENGTH = 5000;

// The anchor guards are the one definition of a valid anchor, so the schema
// wraps them instead of restating the shape. A structural schema would also
// differ from what the server stores: the guards accept any value in the
// fields of the shape they do not check (start/end beside a valid legacy
// anchor) and keep keys they do not name, and the anchor is stored as sent.
const Anchor = z.custom<AnchorData>((v) => isTextRangeAnchor(v) || isElementPathAnchor(v));

const CommentText = z.string().trim().min(1).max(MAX_COMMENT_BODY_LENGTH);

// The user ids to mention. Whether each id is a known user, and the limit on
// how many, are checked by the server after its own lookups.
const Mentions = z.array(z.string().min(1)).optional();

/** The body of `POST /api/versions/:versionId/threads`. */
export const CreateThreadRequest = z.object({
  anchor: Anchor,
  body: CommentText,
  mentions: Mentions
});

export type CreateThreadRequest = z.infer<typeof CreateThreadRequest>;

/** The body of `POST /api/threads/:threadId/comments` and `PATCH /api/comments/:commentId`. */
export const CommentBodyRequest = z.object({
  body: CommentText,
  mentions: Mentions
});

export type CommentBodyRequest = z.infer<typeof CommentBodyRequest>;
