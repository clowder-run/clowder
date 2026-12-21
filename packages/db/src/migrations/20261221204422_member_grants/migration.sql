CREATE TABLE "member_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"member_id" text NOT NULL,
	"project_id" uuid,
	"environment_id" uuid,
	"permissions" jsonb NOT NULL,
	CONSTRAINT "member_grants_target_uidx" UNIQUE NULLS NOT DISTINCT("member_id","project_id","environment_id"),
	CONSTRAINT "member_grants_environment_check" CHECK ("environment_id" is null or "project_id" is not null)
);
--> statement-breakpoint
CREATE INDEX "member_grants_project_idx" ON "member_grants" ("project_id");--> statement-breakpoint
CREATE INDEX "member_grants_environment_idx" ON "member_grants" ("environment_id");--> statement-breakpoint
ALTER TABLE "member_grants" ADD CONSTRAINT "member_grants_member_id_member_id_fkey" FOREIGN KEY ("member_id") REFERENCES "member"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "member_grants" ADD CONSTRAINT "member_grants_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "member_grants" ADD CONSTRAINT "member_grants_environment_id_environments_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE CASCADE;--> statement-breakpoint
-- Whoever joins can do everything, as before, until invitations and sign-in providers carry grants.
-- A trigger, so it also covers members added by servers still running the previous version.
CREATE FUNCTION "grant_everything_to_member"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO "member_grants" ("member_id", "permissions") VALUES (NEW."id", '{"projects": ["read", "write"], "environments": ["read", "write"], "resources": ["read", "write", "deploy", "exec"], "buckets": ["read", "write", "credentials"], "sandboxes": ["read", "write", "exec"], "clusters": ["read", "write"], "s3_connections": ["read", "write"], "git_connections": ["read", "write"], "volumes": ["read", "write"], "notifications": ["read", "write"]}'::jsonb);
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "member_grant_everything" AFTER INSERT ON "member" FOR EACH ROW EXECUTE FUNCTION "grant_everything_to_member"();--> statement-breakpoint
-- Every member could do everything so far, and keeps it. Owners are included, so one who is made a
-- regular member later keeps what they can do today.
INSERT INTO "member_grants" ("member_id", "permissions") SELECT "id", '{"projects": ["read", "write"], "environments": ["read", "write"], "resources": ["read", "write", "deploy", "exec"], "buckets": ["read", "write", "credentials"], "sandboxes": ["read", "write", "exec"], "clusters": ["read", "write"], "s3_connections": ["read", "write"], "git_connections": ["read", "write"], "volumes": ["read", "write"], "notifications": ["read", "write"]}'::jsonb FROM "member";
