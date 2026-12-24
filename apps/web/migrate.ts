import { databaseUrl } from "@clowder/config/env";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";

// It stands in for drizzle-kit, whose other commands must not migrate by accident.
if (process.argv[2] !== "migrate") {
    console.error(
        "This image only has `migrate`. Run other drizzle-kit commands from the repository.",
    );
    process.exit(1);
}

// Runs where the image keeps its files (see the Dockerfile), before a new version starts.
const db = drizzle(databaseUrl());

migrate(db, { migrationsFolder: "migrations" })
    .then(() => {
        console.log("Migrations applied.");

        return db.$client.end();
    })
    .catch((error: Error) => {
        console.error("Migrating the database failed:", error);
        process.exit(1);
    });
