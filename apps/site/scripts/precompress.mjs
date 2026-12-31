// Writes a .br beside every text file of the build, which Caddy serves as it is (its own encoders don't do Brotli).
import { readFile, writeFile } from "node:fs/promises";
import { globSync } from "node:fs";
import { promisify } from "node:util";
import { brotliCompress } from "node:zlib";

const compress = promisify(brotliCompress);

const dist = new URL("../dist/", import.meta.url);

const files = globSync("**/*", { cwd: dist, withFileTypes: true }).filter(
    (entry) =>
        entry.isFile() &&
        (/\.(html|js|css|json|svg|txt|md|xml|sh)$/.test(entry.name) ||
            // /api/search has no extension.
            !entry.name.includes(".")),
);

await Promise.all(
    files.map(async ({ parentPath, name }) => {
        const file = `${parentPath}/${name}`;
        await writeFile(`${file}.br`, await compress(await readFile(file)));
    }),
);

console.log(`Compressed ${files.length} files.`);
