import type { RouterClient } from "@orpc/server";

import { publicProcedure } from "../index";

import { adminRouter } from "./admin";
import { apiKeysRouter } from "./api-keys";
import { auditRouter } from "./audit";
import { clusterRouter } from "./cluster";

import { projectsRouter } from "./projects";
import { environmentsRouter } from "./environments";
import { resourcesRouter } from "./resources";
import { connectionsRouter } from "./connections";
import { backupsRouter } from "./backups";
import { bucketsRouter } from "./buckets";
import { registriesRouter } from "./registries";
import { s3Router } from "./s3";
import { sandboxesRouter } from "./sandboxes";
import { terminalRouter } from "./terminal";
import { volumesRouter } from "./volumes";
import { notificationsRouter } from "./notifications";
import { oidcRouter } from "./oidc";

const healthCheck = publicProcedure.handler(() => {
    return "OK";
});

// Declared by reference: inferring the whole tree exceeds what tsc will serialize (TS7056).
export type AppRouter = {
    admin: typeof adminRouter;
    apiKeys: typeof apiKeysRouter;
    audit: typeof auditRouter;
    cluster: typeof clusterRouter;
    projects: typeof projectsRouter;
    environments: typeof environmentsRouter;
    resources: typeof resourcesRouter;
    connections: typeof connectionsRouter;
    registries: typeof registriesRouter;
    s3: typeof s3Router;
    backups: typeof backupsRouter;
    buckets: typeof bucketsRouter;
    sandboxes: typeof sandboxesRouter;
    volumes: typeof volumesRouter;
    notifications: typeof notificationsRouter;
    oidc: typeof oidcRouter;
    terminal: typeof terminalRouter;
    healthCheck: typeof healthCheck;
};

export const appRouter: AppRouter = {
    admin: adminRouter,
    apiKeys: apiKeysRouter,
    audit: auditRouter,
    cluster: clusterRouter,
    projects: projectsRouter,
    environments: environmentsRouter,
    resources: resourcesRouter,
    connections: connectionsRouter,
    registries: registriesRouter,
    s3: s3Router,
    backups: backupsRouter,
    buckets: bucketsRouter,
    sandboxes: sandboxesRouter,
    volumes: volumesRouter,
    notifications: notificationsRouter,
    oidc: oidcRouter,
    terminal: terminalRouter,
    healthCheck,
};

export type AppRouterClient = RouterClient<AppRouter>;
