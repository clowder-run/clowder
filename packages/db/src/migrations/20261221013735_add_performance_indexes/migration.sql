CREATE INDEX "audit_logs_organization_actor_idx" ON "audit_logs" ("organization_id","actor_id","id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_logs_organization_created_at_idx" ON "audit_logs" ("organization_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "clusters_caddy_resource_idx" ON "clusters" ("caddy_resource_id");--> statement-breakpoint
CREATE INDEX "deployments_resource_ready_idx" ON "deployments" ("resource_id","finished_at" DESC NULLS LAST,"created_at" DESC NULLS LAST) WHERE "name" = 'DeployResource' AND "status" = 'ready';--> statement-breakpoint
CREATE INDEX "deployments_resource_attempted_idx" ON "deployments" ("resource_id","created_at" DESC NULLS LAST) WHERE "name" = 'DeployResource' AND "status" <> 'cancelled';--> statement-breakpoint
CREATE INDEX "deployments_status_created_at_idx" ON "deployments" ("status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "environments_namespace_idx" ON "environments" ("namespace");--> statement-breakpoint
CREATE INDEX "projects_preview_environment_idx" ON "projects" ("preview_environment_id");--> statement-breakpoint
CREATE INDEX "sandboxes_expires_at_idx" ON "sandboxes" ("expires_at");--> statement-breakpoint
CREATE INDEX "member_userId_organizationId_idx" ON "member" ("user_id","organization_id");