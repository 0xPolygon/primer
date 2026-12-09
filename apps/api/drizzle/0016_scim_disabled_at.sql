-- When the identity provider deactivated the person (SCIM, docs/operations/scim.md).
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "disabled_at" timestamp with time zone;
