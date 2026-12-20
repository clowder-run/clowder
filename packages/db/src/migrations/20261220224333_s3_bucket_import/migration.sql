ALTER TABLE "s3_buckets" ADD COLUMN "managed" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "s3_connections" ADD COLUMN "bucket" text;--> statement-breakpoint
ALTER TABLE "s3_connections" ADD CONSTRAINT "s3_connections_bucket_check" CHECK ("bucket" is null or "provider" = 'generic');