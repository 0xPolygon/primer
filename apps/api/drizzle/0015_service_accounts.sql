-- Service accounts become a kind of user (PT-1184). Admins can now create
-- more than one (Claude, Glean, other AI tools); each has its own name and
-- its own API tokens, and actions are attributed to the account that owns
-- the token. The flag lets mention lists, user search and email
-- notifications skip every service account, not only the seeded one.
ALTER TABLE "users" ADD COLUMN "is_service_account" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- The Claude service account (seeded by 0011_seed_service_user) keeps its id,
-- name and tokens; it is now one service account among others.
UPDATE "users" SET "is_service_account" = true WHERE "id" = 'service-claude';
