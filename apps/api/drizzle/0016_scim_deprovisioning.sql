-- SCIM deprovisioning (docs/operations/scim.md): when the identity provider
-- deactivated the person, and the sign-in subject that adopted a provisional
-- SCIM row.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "disabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "oidc_subject" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "users_oidc_subject_unique" ON "users" USING btree ("oidc_subject");
