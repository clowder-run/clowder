ALTER TABLE "backups" DROP CONSTRAINT "backups_every_check";--> statement-breakpoint
ALTER TABLE "backup_runs" ADD COLUMN "machine_id" text;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "cron" text;--> statement-breakpoint
UPDATE "backups" SET "cron" = concat_ws(' ', split_part("at", ':', 2)::int, split_part("at", ':', 1)::int, '*', '*', CASE WHEN "every" = 'week' THEN "weekday"::text ELSE '*' END);--> statement-breakpoint
ALTER TABLE "backups" ALTER COLUMN "cron" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "keep" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "backups" ADD COLUMN "next_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "backups" DROP COLUMN "every";--> statement-breakpoint
ALTER TABLE "backups" DROP COLUMN "weekday";--> statement-breakpoint
ALTER TABLE "backups" DROP COLUMN "at";
