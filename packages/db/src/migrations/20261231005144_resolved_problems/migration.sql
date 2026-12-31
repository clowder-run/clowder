CREATE TABLE "resolved_problems" (
	"id" uuid PRIMARY KEY,
	"cluster_id" uuid NOT NULL,
	"resource_id" uuid,
	"problem" text,
	"issues" jsonb DEFAULT '[]' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone NOT NULL,
	CONSTRAINT "resolved_problems_subject_check" CHECK (("resource_id" is null) <> ("problem" is null))
);
--> statement-breakpoint
CREATE INDEX "resolved_problems_cluster_idx" ON "resolved_problems" ("cluster_id","resolved_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "resolved_problems_resource_idx" ON "resolved_problems" ("resource_id");--> statement-breakpoint
ALTER TABLE "resolved_problems" ADD CONSTRAINT "resolved_problems_cluster_id_clusters_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "clusters"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "resolved_problems" ADD CONSTRAINT "resolved_problems_resource_id_resources_id_fkey" FOREIGN KEY ("resource_id") REFERENCES "resources"("id") ON DELETE CASCADE;