CREATE TABLE "backup_buckets" (
	"resource_id" uuid PRIMARY KEY,
	"cluster_id" uuid NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "backup_restores" (
	"id" uuid PRIMARY KEY,
	"backup_id" uuid NOT NULL,
	"run_id" text,
	"target" timestamp with time zone,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"docker_volume" text NOT NULL,
	"machine" text NOT NULL,
	"project_id" uuid NOT NULL,
	"environment_id" uuid NOT NULL,
	"resource_id" uuid,
	"status" text DEFAULT 'running' NOT NULL,
	"error" text,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "backup_runs" (
	"id" text PRIMARY KEY,
	"backup_id" uuid NOT NULL,
	"trigger" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"snapshot" text,
	"added_bytes" bigint DEFAULT 0 NOT NULL,
	"error" text,
	"source" jsonb,
	"expired" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "backups" (
	"id" uuid PRIMARY KEY,
	"cluster_id" uuid NOT NULL,
	"bucket_id" uuid NOT NULL,
	"resource_id" uuid,
	"project_id" uuid,
	"environment_id" uuid,
	"kind" text NOT NULL,
	"volume" text NOT NULL,
	"docker_volume" text NOT NULL,
	"service" text,
	"resource" text NOT NULL,
	"key" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"every" text NOT NULL,
	"weekday" integer DEFAULT 0 NOT NULL,
	"at" text NOT NULL,
	"time_zone" text NOT NULL,
	"keep_days" integer NOT NULL,
	"pitr" boolean DEFAULT false NOT NULL,
	"request" uuid,
	"stored_bytes" bigint DEFAULT 0 NOT NULL,
	"pitr_from" timestamp with time zone,
	"pitr_to" timestamp with time zone,
	"problem" text,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "backups_kind_check" CHECK ("kind" in ('volume', 'postgres')),
	CONSTRAINT "backups_every_check" CHECK ("every" in ('day', 'week'))
);
--> statement-breakpoint
CREATE INDEX "backup_buckets_cluster_idx" ON "backup_buckets" ("cluster_id");--> statement-breakpoint
CREATE UNIQUE INDEX "backup_buckets_default_uidx" ON "backup_buckets" ("cluster_id") WHERE "is_default";--> statement-breakpoint
CREATE INDEX "backup_restores_backup_idx" ON "backup_restores" ("backup_id");--> statement-breakpoint
CREATE INDEX "backup_runs_backup_idx" ON "backup_runs" ("backup_id","started_at");--> statement-breakpoint
CREATE INDEX "backups_cluster_idx" ON "backups" ("cluster_id");--> statement-breakpoint
CREATE INDEX "backups_bucket_idx" ON "backups" ("bucket_id");--> statement-breakpoint
CREATE INDEX "backups_resource_idx" ON "backups" ("resource_id");--> statement-breakpoint
CREATE UNIQUE INDEX "backups_enabled_volume_uidx" ON "backups" ("resource_id","volume") WHERE "enabled";--> statement-breakpoint
ALTER TABLE "backup_buckets" ADD CONSTRAINT "backup_buckets_resource_id_s3_buckets_resource_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "s3_buckets"("resource_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "backup_buckets" ADD CONSTRAINT "backup_buckets_cluster_id_clusters_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "clusters"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "backup_restores" ADD CONSTRAINT "backup_restores_backup_id_backups_id_fkey" FOREIGN KEY ("backup_id") REFERENCES "backups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "backup_restores" ADD CONSTRAINT "backup_restores_run_id_backup_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "backup_runs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "backup_restores" ADD CONSTRAINT "backup_restores_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "backup_restores" ADD CONSTRAINT "backup_restores_environment_id_environments_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "backup_restores" ADD CONSTRAINT "backup_restores_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "backup_runs" ADD CONSTRAINT "backup_runs_backup_id_backups_id_fkey" FOREIGN KEY ("backup_id") REFERENCES "backups"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_cluster_id_clusters_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "clusters"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_bucket_id_backup_buckets_resource_id_fkey" FOREIGN KEY ("bucket_id") REFERENCES "backup_buckets"("resource_id") DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "backups" ADD CONSTRAINT "backups_environment_id_environments_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE SET NULL;--> statement-breakpoint
-- Channels that hear about a cluster's health hear about its backups too. Turn it off per channel.
UPDATE "notification_channels" SET "events" = "events" || '["backup.failed"]'::jsonb WHERE "events" @> '["cluster.unhealthy"]'::jsonb;--> statement-breakpoint
UPDATE "notification_channels" SET "events" = "events" || '["backup.recovered"]'::jsonb WHERE "events" @> '["cluster.recovered"]'::jsonb;
