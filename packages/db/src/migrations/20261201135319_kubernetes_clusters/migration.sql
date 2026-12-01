CREATE TABLE "kubernetes_clusters" (
	"cluster_id" uuid PRIMARY KEY,
	"server" text NOT NULL,
	"certificate" text,
	"token" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "clusters" ALTER COLUMN "sidecar_url" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "clusters" ALTER COLUMN "sidecar_token" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "kubernetes_clusters" ADD CONSTRAINT "kubernetes_clusters_cluster_id_clusters_id_fkey" FOREIGN KEY ("cluster_id") REFERENCES "clusters"("id") ON DELETE CASCADE;