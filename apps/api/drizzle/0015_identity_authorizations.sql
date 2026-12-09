-- Identity as authorizations. Re-runnable: every statement is guarded, and the
-- backfill touches only rows still in their pre-0015 shape. The scope lists
-- below mirror FULL_ACCESS and the default bundle (read, write, share) in
-- packages/api-types/src/scopes.ts; migrations.upgrade.test.ts pins them.
-- Cutover: keys people created unscoped get every scope; keys from the old
-- device login and OAuth consents get the default bundle; scoped keys and
-- service tokens keep their scopes (plus documents:create_org where they could
-- create documents, which were org-visible before); every OAuth code and token
-- is tied to its grant.
--
-- Create-capable scoped keys and service tokens keep creating org-visible
-- documents. Runs only on the first application (before the table below exists),
-- so a key created later with documents:write alone is never widened.
DO $$ BEGIN
  IF to_regclass('public.oauth_consent_requests') IS NULL THEN
    UPDATE "api_tokens" SET "scopes" = array_append("scopes", 'documents:create_org')
    WHERE 'documents:write' = ANY("scopes") AND NOT ('documents:create_org' = ANY("scopes"));
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "oauth_consent_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"csrf_hash" text NOT NULL,
	"session_id" text NOT NULL,
	"user_id" text NOT NULL,
	"client_id" text NOT NULL,
	"redirect_uri" text,
	"code_challenge" text,
	"state" text,
	"requested" text[] NOT NULL,
	"resource_path" text DEFAULT '/mcp' NOT NULL,
	"device_authorization_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_consent_requests_csrf_hash_unique" UNIQUE("csrf_hash")
);
--> statement-breakpoint
ALTER TABLE "comments" ADD COLUMN IF NOT EXISTS "via" jsonb;
--> statement-breakpoint
ALTER TABLE "device_authorizations" ADD COLUMN IF NOT EXISTS "client_id" text;
--> statement-breakpoint
ALTER TABLE "device_authorizations" ADD COLUMN IF NOT EXISTS "requested_scopes" text[];
--> statement-breakpoint
ALTER TABLE "device_authorizations" ADD COLUMN IF NOT EXISTS "resource_path" text;
--> statement-breakpoint
ALTER TABLE "device_authorizations" ADD COLUMN IF NOT EXISTS "grant_id" uuid;
--> statement-breakpoint
ALTER TABLE "device_authorizations" ADD COLUMN IF NOT EXISTS "label" text;
--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN IF NOT EXISTS "via" jsonb;
--> statement-breakpoint
ALTER TABLE "oauth_access_tokens" ADD COLUMN IF NOT EXISTS "grant_id" uuid;
--> statement-breakpoint
ALTER TABLE "oauth_access_tokens" ADD COLUMN IF NOT EXISTS "resource_path" text;
--> statement-breakpoint
ALTER TABLE "oauth_authorization_codes" ADD COLUMN IF NOT EXISTS "grant_id" uuid;
--> statement-breakpoint
ALTER TABLE "oauth_authorization_codes" ADD COLUMN IF NOT EXISTS "resource_path" text;
--> statement-breakpoint
ALTER TABLE "oauth_consents" ADD COLUMN IF NOT EXISTS "label" text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE "oauth_consents" ADD COLUMN IF NOT EXISTS "resource_path" text DEFAULT '/mcp' NOT NULL;
--> statement-breakpoint
ALTER TABLE "oauth_consents" ADD COLUMN IF NOT EXISTS "last_used_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "oauth_refresh_tokens" ADD COLUMN IF NOT EXISTS "grant_id" uuid;
--> statement-breakpoint
ALTER TABLE "oauth_refresh_tokens" ADD COLUMN IF NOT EXISTS "resource_path" text;
--> statement-breakpoint
ALTER TABLE "threads" ADD COLUMN IF NOT EXISTS "resolved_via" jsonb;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "oauth_consent_requests" ADD CONSTRAINT "oauth_consent_requests_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "oauth_consent_requests" ADD CONSTRAINT "oauth_consent_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "oauth_consent_requests" ADD CONSTRAINT "oauth_consent_requests_client_id_oauth_clients_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("client_id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "oauth_consent_requests" ADD CONSTRAINT "oauth_consent_requests_device_authorization_id_device_authorizations_id_fk" FOREIGN KEY ("device_authorization_id") REFERENCES "public"."device_authorizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "device_authorizations" ADD CONSTRAINT "device_authorizations_client_id_oauth_clients_client_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("client_id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "device_authorizations" ADD CONSTRAINT "device_authorizations_grant_id_oauth_consents_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."oauth_consents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "oauth_access_tokens" ADD CONSTRAINT "oauth_access_tokens_grant_id_oauth_consents_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."oauth_consents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "oauth_authorization_codes" ADD CONSTRAINT "oauth_authorization_codes_grant_id_oauth_consents_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."oauth_consents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "oauth_refresh_tokens" ADD CONSTRAINT "oauth_refresh_tokens_grant_id_oauth_consents_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."oauth_consents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
-- Keys from the old device login: unscoped, and the only keys master gave an
-- expiry. They get the default bundle.
UPDATE "api_tokens" SET "scopes" = ARRAY['documents:read','users:read','documents:write','comments:write','events:write','folders:write','collaborators:manage','documents:publish','documents:create_org']::text[] WHERE "scopes" IS NULL AND "expires_at" IS NOT NULL;
--> statement-breakpoint
-- Unscoped keys people created get every scope.
UPDATE "api_tokens" SET "scopes" = ARRAY['documents:read','documents:write','comments:write','events:write','collaborators:manage','users:read','documents:publish','documents:create_org','documents:share_external','documents:delete','folders:write']::text[] WHERE "scopes" IS NULL;
--> statement-breakpoint
-- Pre-grant consents (they hold no fine scope, e.g. ["primer"]) become grants
-- holding the default bundle.
UPDATE "oauth_consents" g
SET "scopes" = '["documents:read","users:read","documents:write","comments:write","events:write","folders:write","collaborators:manage","documents:publish","documents:create_org"]'::jsonb, "label" = cl."client_name", "resource_path" = '/mcp'
FROM "oauth_clients" cl
WHERE cl."client_id" = g."client_id" AND NOT (g."scopes" ?| ARRAY['documents:read','documents:write','comments:write','events:write','collaborators:manage','users:read','documents:publish','documents:create_org','documents:share_external','documents:delete','folders:write']);
--> statement-breakpoint
-- A live code or token whose person never had a consent row gets one.
INSERT INTO "oauth_consents" ("id", "user_id", "client_id", "scopes", "label", "resource_path")
SELECT gen_random_uuid(), r."user_id", r."client_id", '["documents:read","users:read","documents:write","comments:write","events:write","folders:write","collaborators:manage","documents:publish","documents:create_org"]'::jsonb, cl."client_name", '/mcp'
FROM (
  SELECT "user_id", "client_id" FROM "oauth_refresh_tokens"
  WHERE "grant_id" IS NULL AND "revoked_at" IS NULL AND "rotated_at" IS NULL AND "expires_at" > now()
  UNION
  SELECT "user_id", "client_id" FROM "oauth_access_tokens" WHERE "grant_id" IS NULL AND "expires_at" > now()
  UNION
  SELECT "user_id", "client_id" FROM "oauth_authorization_codes"
  WHERE "grant_id" IS NULL AND "consumed_at" IS NULL AND "expires_at" > now()
) r
JOIN "oauth_clients" cl ON cl."client_id" = r."client_id"
ON CONFLICT ("user_id", "client_id") DO NOTHING;
--> statement-breakpoint
UPDATE "oauth_refresh_tokens" t SET "grant_id" = g."id", "scopes" = g."scopes"
FROM "oauth_consents" g
WHERE t."grant_id" IS NULL AND g."user_id" = t."user_id" AND g."client_id" = t."client_id";
--> statement-breakpoint
UPDATE "oauth_access_tokens" t SET "grant_id" = g."id", "scopes" = g."scopes"
FROM "oauth_consents" g
WHERE t."grant_id" IS NULL AND g."user_id" = t."user_id" AND g."client_id" = t."client_id";
--> statement-breakpoint
UPDATE "oauth_authorization_codes" t SET "grant_id" = g."id", "scopes" = g."scopes"
FROM "oauth_consents" g
WHERE t."grant_id" IS NULL AND g."user_id" = t."user_id" AND g."client_id" = t."client_id";
--> statement-breakpoint
-- What is left is dead (expired, rotated, revoked or consumed): nothing may
-- run without a grant.
DELETE FROM "oauth_refresh_tokens" WHERE "grant_id" IS NULL;
--> statement-breakpoint
DELETE FROM "oauth_access_tokens" WHERE "grant_id" IS NULL;
--> statement-breakpoint
DELETE FROM "oauth_authorization_codes" WHERE "grant_id" IS NULL;
