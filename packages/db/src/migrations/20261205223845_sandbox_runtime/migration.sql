ALTER TABLE "sandboxes" DROP CONSTRAINT "sandboxes_ttl_check";--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "runtime" text;--> statement-breakpoint
ALTER TABLE "sandboxes" DROP COLUMN "ttl_seconds";