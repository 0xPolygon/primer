CREATE TABLE "doc_records" (
	"document_id" uuid NOT NULL,
	"collection" text NOT NULL,
	"record_id" text NOT NULL,
	"data" jsonb NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"updated_by" text NOT NULL,
	"updated_via" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_records_document_id_collection_record_id_pk" PRIMARY KEY("document_id","collection","record_id")
);
--> statement-breakpoint
CREATE TABLE "widgets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"document_id" uuid NOT NULL,
	"block_id" text NOT NULL,
	"draft_source" text,
	"draft_rows" jsonb,
	"draft_collection" text,
	"draft_errors" jsonb,
	"published_source" text,
	"published_svg_light" text,
	"published_svg_dark" text,
	"published_hash" text,
	"rows" jsonb,
	"collection" text,
	"updated_by" text NOT NULL,
	"updated_via" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "format" text;--> statement-breakpoint
ALTER TABLE "live_connections" ADD COLUMN "via" jsonb;--> statement-breakpoint
ALTER TABLE "versions" ADD COLUMN "live_export" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Until now a live document gained later versions only as frozen exports.
UPDATE "versions" SET "live_export" = true FROM "documents" WHERE "versions"."document_id" = "documents"."id" AND "documents"."mode" = 'live' AND "versions"."version_number" > 1;--> statement-breakpoint
ALTER TABLE "doc_records" ADD CONSTRAINT "doc_records_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_records" ADD CONSTRAINT "doc_records_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "widgets" ADD CONSTRAINT "widgets_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "widgets" ADD CONSTRAINT "widgets_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "widgets_document_id_idx" ON "widgets" USING btree ("document_id");