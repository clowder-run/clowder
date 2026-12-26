ALTER TABLE "backup_runs" ADD COLUMN "expired_at" timestamp with time zone;--> statement-breakpoint
UPDATE "backup_runs" SET "expired_at" = now() WHERE "expired";
