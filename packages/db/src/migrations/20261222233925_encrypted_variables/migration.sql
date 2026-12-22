-- `resources` first, the order deploys lock these tables in.
ALTER TABLE "resources" ADD CONSTRAINT "resources_variables_intact" CHECK ("settings"->>'env' not like 'enc:v1:%' or "settings"->>'env' ~ '^enc:v1:[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]*$') NOT VALID;--> statement-breakpoint
ALTER TABLE "resource_deployment_inputs" RENAME COLUMN "env" TO "encrypted_env";
