import { execFileSync } from "node:child_process";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { prepareDockerfile, readBuildOutput } from "../../packages/uncloud/src/railpack";

describe("readBuildOutput", () => {
    it("never follows a symlink the repository's commands left in place of a file", async () => {
        const dir = mkdtempSync(join(tmpdir(), "railpack-output-"));
        writeFileSync(join(dir, "secret"), "hunter2");
        writeFileSync(join(dir, "railpack.log"), "planned");
        symlinkSync(join(dir, "secret"), join(dir, "linked.log"));

        await expect(readBuildOutput(join(dir, "railpack.log"))).resolves.toBe("planned");
        await expect(readBuildOutput(join(dir, "linked.log"))).rejects.toThrow("is not a file");
    });
});

describe("prepareDockerfile", () => {
    it("hands Railpack each variable whole, newlines and quotes included", () => {
        const env = {
            RAILPACK_BUILD_CMD: "pnpm install\npnpm build",
            "IT'S": "a 'quoted' $HOME",
            EMPTY: "",
        };

        const dir = mkdtempSync(join(tmpdir(), "railpack-prepare-"));

        // The secrets BuildKit mounts; an empty value gets none.
        writeFileSync(join(dir, "env0"), env.RAILPACK_BUILD_CMD);
        writeFileSync(join(dir, "env1"), env["IT'S"]);

        // A stand-in Railpack that prints each argument on its own NUL-terminated line.
        writeFileSync(join(dir, "railpack"), '#!/bin/sh\nprintf "%s\\0" "$@"\n', { mode: 0o755 });

        const run = prepareDockerfile(env)
            .split("\n")
            .filter((line) => !line.startsWith("FROM") && !line.startsWith("COPY"))
            .join("\n")
            .replace(/^RUN [^\\]*\\\n/u, "")
            .replaceAll("/run/secrets/", `${dir}/`)
            .replace("/railpack prepare", `${dir}/railpack prepare`)
            .replaceAll("/out", `${dir}/out`)
            .replace("> " + `${dir}/out/railpack.log 2>&1 || true`, "");

        const args = execFileSync("sh", ["-c", run], { encoding: "utf8" }).split("\0");

        expect(args.slice(0, 8)).toEqual([
            "prepare",
            "/app",
            "--env",
            "RAILPACK_BUILD_CMD=pnpm install\npnpm build",
            "--env",
            "IT'S=a 'quoted' $HOME",
            "--env",
            "EMPTY=",
        ]);
    });
});
