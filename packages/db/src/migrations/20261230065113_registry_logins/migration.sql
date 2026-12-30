CREATE TABLE "registry_logins" (
	"id" uuid PRIMARY KEY,
	"organization_id" text NOT NULL,
	"registry" text NOT NULL,
	"username" text NOT NULL,
	"password" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "registry_logins_organization_registry_uidx" UNIQUE("organization_id","registry")
);
--> statement-breakpoint
ALTER TABLE "registry_logins" ADD CONSTRAINT "registry_logins_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;