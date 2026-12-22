ALTER TABLE "resources" ADD COLUMN "draft_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "resources" ADD COLUMN "env_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE FUNCTION "count_resource_revisions"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW."draft_spec" IS DISTINCT FROM OLD."draft_spec" THEN NEW."draft_revision" := OLD."draft_revision" + 1; END IF;
	IF NEW."settings"->>'env' IS DISTINCT FROM OLD."settings"->>'env' THEN NEW."env_revision" := OLD."env_revision" + 1; END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "resource_revisions" BEFORE UPDATE ON "resources" FOR EACH ROW EXECUTE FUNCTION "count_resource_revisions"();--> statement-breakpoint
-- Reading a resource no longer shows the values of its Variables, which `resources:secrets` does
-- instead. Everything that could read them so far gets it.
UPDATE "apikey" SET "permissions" = jsonb_insert("permissions"::jsonb, '{resources,0}', '"secrets"', true)::text WHERE CASE WHEN "permissions" IS JSON OBJECT THEN "permissions"::jsonb->'resources' ? 'read' ELSE false END;--> statement-breakpoint
UPDATE "member_grants" SET "permissions" = jsonb_insert("permissions", '{resources,0}', '"secrets"', true) WHERE "permissions"->'resources' ? 'read';--> statement-breakpoint
CREATE OR REPLACE FUNCTION "grant_everything_to_member"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO "member_grants" ("member_id", "permissions") VALUES (NEW."id", '{"projects": ["read", "write"], "environments": ["read", "write"], "resources": ["read", "secrets", "write", "deploy", "exec"], "buckets": ["read", "write", "credentials"], "sandboxes": ["read", "write", "exec"], "clusters": ["read", "write"], "s3_connections": ["read", "write"], "git_connections": ["read", "write"], "volumes": ["read", "write"], "notifications": ["read", "write"]}'::jsonb);
	RETURN NEW;
END;
$$;
