CREATE TABLE "document_search_text" (
	"document_id" uuid PRIMARY KEY NOT NULL,
	"body" text NOT NULL,
	"indexed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "live_index_cursor" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"cursor" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "document_search_text" ADD CONSTRAINT "document_search_text_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;