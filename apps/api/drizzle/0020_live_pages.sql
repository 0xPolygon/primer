ALTER TABLE "documents" ADD COLUMN "format" text;--> statement-breakpoint
ALTER TABLE "versions" ADD COLUMN "live_export" boolean DEFAULT false NOT NULL;