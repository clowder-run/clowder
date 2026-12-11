import { defineConfig } from "vite-plus";

// Oracle files only: the main suite's setup boots Postgres, which no oracle needs.
export default defineConfig({
    test: { include: ["tests/oracles/**/*.oracle.test.ts"] },
});
