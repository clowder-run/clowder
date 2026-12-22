import { inject } from "vite-plus/test";

// Never let integration tests or workflow queues use the developer's database.
process.env.DATABASE_URL = inject("databaseUrl");

// CI sets a placeholder for varlock. Files that encrypt set their own once their tests run, so rows
// their `beforeAll` wrote under the placeholder couldn't be read.
delete process.env.APP_SECRET;
