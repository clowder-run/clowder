ALTER TABLE "backup_runs" ADD COLUMN "resource" text;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "machine_id" text;