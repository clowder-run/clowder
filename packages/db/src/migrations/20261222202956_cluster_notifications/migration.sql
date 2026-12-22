ALTER TABLE "clusters" ADD COLUMN "health_problem" text;--> statement-breakpoint
-- Connections that hear about failed deployments hear about clusters too. Generic webhooks keep their
-- events: their receivers may expect every message to carry a deployment.
UPDATE "notification_channels" SET "events" = "events" || '["cluster.unhealthy", "cluster.recovered"]'::jsonb WHERE "type" <> 'webhook' AND "events" @> '["deployment.failed"]'::jsonb;
