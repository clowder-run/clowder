ALTER TABLE "clusters" ADD COLUMN "crash_loops" jsonb;--> statement-breakpoint
-- Channels that hear about a cluster's health hear about its resources too. Turn it off per channel.
UPDATE "notification_channels" SET "events" = "events" || '["resource.crashing"]'::jsonb WHERE "events" @> '["cluster.unhealthy"]'::jsonb;--> statement-breakpoint
UPDATE "notification_channels" SET "events" = "events" || '["resource.recovered"]'::jsonb WHERE "events" @> '["cluster.recovered"]'::jsonb;
