import { defineConfig } from "vite-plus";

// The image's migrator, one self-contained file. CommonJS, for the name installed compose files run.
export default defineConfig({
    ssr: { noExternal: true, target: "node" },
    build: {
        ssr: "migrate.ts",
        outDir: "dist",
        emptyOutDir: true,
        rollupOptions: {
            output: { format: "cjs", entryFileNames: "bin.cjs", codeSplitting: false },
        },
    },
});
