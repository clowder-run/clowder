CREATE TABLE "oidc_providers" (
	"id" uuid PRIMARY KEY,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"issuer" text NOT NULL,
	"client_id" text NOT NULL,
	"client_secret" text NOT NULL,
	"domains" text[] NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"allow_password_login" boolean DEFAULT true NOT NULL,
	"link_accounts" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "oidc_providers_organization_idx" ON "oidc_providers" ("organization_id");--> statement-breakpoint
CREATE INDEX "oidc_providers_domains_idx" ON "oidc_providers" USING gin ("domains");--> statement-breakpoint
ALTER TABLE "oidc_providers" ADD CONSTRAINT "oidc_providers_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;