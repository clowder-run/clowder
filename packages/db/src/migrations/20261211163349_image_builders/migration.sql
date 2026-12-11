CREATE TABLE "builders" (
	"resource_id" uuid PRIMARY KEY,
	"cluster_id" uuid NOT NULL,
	"machine" text NOT NULL,
	"runtime" text,
	"cache_gb" integer DEFAULT 10 NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deployments" ADD COLUMN "build_spec" text;--> statement-breakpoint
CREATE INDEX "builders_cluster_idx" ON "builders" ("cluster_id");--> statement-breakpoint
CREATE UNIQUE INDEX "builders_default_idx" ON "builders" ("cluster_id") WHERE "is_default";--> statement-breakpoint
ALTER TABLE "builders" ADD CONSTRAINT "builders_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "builders" ADD CONSTRAINT "builders_cluster_id_clusters_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "clusters"("id") ON DELETE CASCADE;