CREATE TABLE "api_key_environments" (
	"api_key_id" text,
	"project_id" uuid NOT NULL,
	"environment_id" uuid,
	CONSTRAINT "api_key_environments_pkey" PRIMARY KEY("api_key_id","environment_id")
);
--> statement-breakpoint
CREATE TABLE "api_key_projects" (
	"api_key_id" text,
	"project_id" uuid,
	"all_environments" boolean DEFAULT true NOT NULL,
	CONSTRAINT "api_key_projects_pkey" PRIMARY KEY("api_key_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "apikey" ADD COLUMN "target_scope" text DEFAULT 'all' NOT NULL;--> statement-breakpoint
CREATE INDEX "api_key_environments_key_project_idx" ON "api_key_environments" ("api_key_id","project_id");--> statement-breakpoint
CREATE INDEX "api_key_environments_environment_idx" ON "api_key_environments" ("environment_id");--> statement-breakpoint
CREATE INDEX "api_key_projects_project_idx" ON "api_key_projects" ("project_id");--> statement-breakpoint
ALTER TABLE "api_key_environments" ADD CONSTRAINT "api_key_environments_api_key_id_apikey_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "apikey"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "api_key_environments" ADD CONSTRAINT "api_key_environments_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "api_key_environments" ADD CONSTRAINT "api_key_environments_environment_id_environments_id_fkey" FOREIGN KEY ("environment_id") REFERENCES "environments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "api_key_environments" ADD CONSTRAINT "api_key_environments_project_fk" FOREIGN KEY ("api_key_id","project_id") REFERENCES "api_key_projects"("api_key_id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "api_key_projects" ADD CONSTRAINT "api_key_projects_api_key_id_apikey_id_fkey" FOREIGN KEY ("api_key_id") REFERENCES "apikey"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "api_key_projects" ADD CONSTRAINT "api_key_projects_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "apikey" ADD CONSTRAINT "apikey_target_scope_check" CHECK ("target_scope" in ('all', 'selected'));