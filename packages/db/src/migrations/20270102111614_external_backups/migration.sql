ALTER TABLE "backups" ADD COLUMN "external" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "backup_restores" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "backup_restores" ALTER COLUMN "environment_id" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "backups_enabled_external_uidx" ON "backups" ("cluster_id","docker_volume") WHERE "enabled" and "external";