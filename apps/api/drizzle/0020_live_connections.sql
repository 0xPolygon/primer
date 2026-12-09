CREATE TABLE "live_connections" (
	"user_id" text NOT NULL,
	"document_id" uuid NOT NULL,
	"credential_hash" text DEFAULT '' NOT NULL,
	"grant_id" uuid,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "live_connections_user_id_document_id_credential_hash_pk" PRIMARY KEY("user_id","document_id","credential_hash")
);
--> statement-breakpoint
ALTER TABLE "live_connections" ADD CONSTRAINT "live_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "live_connections" ADD CONSTRAINT "live_connections_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "live_connections_credential_idx" ON "live_connections" USING btree ("credential_hash");--> statement-breakpoint
CREATE INDEX "live_connections_document_idx" ON "live_connections" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX "live_connections_grant_idx" ON "live_connections" USING btree ("grant_id");