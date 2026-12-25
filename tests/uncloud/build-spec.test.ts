import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";
import { checkoutPath, registryAddress, serviceMachines } from "../../packages/uncloud/src/build";
import {
    appCompose,
    buildSpec,
    builtImage,
    composeBuilds,
    repositoryPath,
    withBuiltImages,
} from "../../packages/uncloud/src/build-spec";
import { builderCompose } from "../../packages/uncloud/src/builder";
import { railpackOptions } from "../../packages/uncloud/src/buildctl";
import { formatComposeFile, interpolateCompose } from "../../packages/uncloud/src/compose";

describe("composeBuilds", () => {
    it("builds services without an image, and those told to with pull_policy", () => {
        const builds = composeBuilds(`
services:
  short:
    build: .
  long:
    build: { context: app, dockerfile: docker/web.Dockerfile, target: run, args: { PORT: 80, DEBUG: true } }
    image: ignored
    pull_policy: build
  pulled:
    build: .
    image: nginx
  plain:
    image: postgres
`);

        expect(builds).toEqual([
            {
                service: "short",
                context: ".",
                dockerfile: undefined,
                railpack: false,
                railpackEnv: {},
                target: undefined,
                args: {},
            },
            {
                service: "long",
                context: "app",
                dockerfile: "docker/web.Dockerfile",
                railpack: false,
                railpackEnv: {},
                target: "run",
                args: { PORT: "80", DEBUG: "true" },
            },
        ]);
    });

    it("reads arguments from a list, merge keys and Variables, with a literal $ unescaped", () => {
        const spec = interpolateCompose(
            `
x-base: &base
  build: { context: ., args: ["TOKEN=\${TOKEN}", "PRICE=a=$$5"] }
services:
  web: { <<: *base }
`,
            "TOKEN=secret",
        );

        expect(composeBuilds(spec)).toMatchObject([
            { service: "web", args: { TOKEN: "secret", PRICE: "a=$5" } },
        ]);
    });

    it("builds with Railpack when told to with x-railpack", () => {
        expect(
            composeBuilds("services:\n  web:\n    build: { context: app, x-railpack: true }\n"),
        ).toMatchObject([
            { service: "web", context: "app", dockerfile: undefined, railpack: true },
        ]);
    });

    it.each([
        [
            "build: { context: ., dockerfile: Dockerfile, x-railpack: true }",
            "both dockerfile and x-railpack",
        ],
        ["build: { context: ., x-railpack: yes please }", "can't read"],
        ["build: { context: ., x-railpack: { run: make } }", "can't read"],
        ["build: { context: ., secrets: [npm] }", "build.secrets"],
        ["build: { context: ., args: [TOKEN] }", "no value for the build argument TOKEN"],
        ["build: { context: ., args: { TOKEN: } }", "no value for the build argument TOKEN"],
        ["build: { context: [a] }", "can't read"],
    ])("refuses %s", (build, message) => {
        expect(() => composeBuilds(`services:\n  web:\n    ${build}\n`)).toThrow(message);
    });
});

describe("appCompose", () => {
    it("builds a directory as one service named after the repository, on HTTPS at its PORT", () => {
        expect(
            parse(appCompose("git@git.example.com:acme/My_Shop.git", "apps/api", false, true)),
        ).toEqual({
            services: {
                "my-shop": {
                    build: { context: "apps/api" },
                    environment: { PORT: "8080" },
                    "x-ports": ["8080/https"],
                },
            },
        });
    });

    it("builds a named Dockerfile from its own directory", () => {
        const compose = appCompose(
            "https://git.example.com/acme/shop",
            "docker/web.Dockerfile",
            true,
            false,
        );

        expect(parse(compose).services.shop).toEqual({
            build: { context: "docker", dockerfile: "web.Dockerfile" },
            // Without a reserved domain, a port without a hostname couldn't deploy.
            environment: { PORT: "8080" },
        });
        expect(composeBuilds(compose)).toMatchObject([
            { service: "shop", context: "docker", dockerfile: "web.Dockerfile", railpack: false },
        ]);
    });
});

describe("repositoryPath", () => {
    it("resolves against the Compose file's directory", () => {
        expect(repositoryPath("web", "deploy", "..")).toBe(".");
        expect(repositoryPath("web", "deploy", "../apps/web")).toBe("apps/web");
        expect(repositoryPath("web", ".", "./..data")).toBe("..data");
    });

    it.each(["..", "../../other", "/etc", "https://github.com/a/b.git", "git@github.com:a/b"])(
        "refuses %s",
        (path) => {
            expect(() => repositoryPath("web", ".", path)).toThrow("Service web builds from");
        },
    );
});

describe("checkoutPath", () => {
    it("follows links inside the checkout and refuses ones that leave it", async () => {
        const directory = await realpath(await mkdtemp(join(tmpdir(), "clowder-build-test-")));
        const [build] = composeBuilds("services:\n  web:\n    build: .\n");

        try {
            const root = join(directory, "source");
            await mkdir(join(root, "app"), { recursive: true });
            // Shares the root's prefix without being inside it.
            await mkdir(join(directory, "source-secrets"));
            await writeFile(join(root, "app/Dockerfile"), "FROM scratch\n");
            await symlink("app", join(root, "inside"));
            await symlink("../source-secrets", join(root, "outside"));
            await symlink("/etc/passwd", join(root, "Dockerfile"));

            expect(await checkoutPath(root, build!, ".")).toBe(root);
            expect(await checkoutPath(root, build!, "inside/Dockerfile")).toBe(
                join(root, "app/Dockerfile"),
            );
            await expect(checkoutPath(root, build!, "outside")).rejects.toThrow("outside");
            await expect(checkoutPath(root, build!, "Dockerfile")).rejects.toThrow("outside");
            await expect(checkoutPath(root, build!, "missing")).rejects.toThrow("isn't in");
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
});

describe("built images", () => {
    const [build] = composeBuilds(
        "services:\n  My_App:\n    build: { context: ., args: { A: 1 } }\n",
    );

    const commit = "0123456789abcdef0123456789abcdef01234567";

    it("names an image after its commit and settings", () => {
        const image = builtImage("shop-k3f9x2", commit, build!);

        expect(image).toMatch(
            /^clowder\.internal\/shop-k3f9x2\/my-app:0123456789ab-[0-9a-f]{12}$/u,
        );
        expect(builtImage("shop-k3f9x2", commit, build!)).toBe(image);
        expect(builtImage("shop-k3f9x2", commit, { ...build!, args: { A: "2" } })).not.toBe(image);
    });

    it("runs the image without pulling it, keeping aliases and other services as they were", () => {
        const compose = withBuiltImages(
            `
x-env: &env { PRICE: $$5, PORT: "22:22" }
services:
  web: { build: ., environment: *env, command: "echo $$HOME" }
  db: { image: postgres, environment: *env }
`,
            { web: "clowder.internal/a/web:1" },
        );

        expect(parse(compose).services).toEqual({
            web: {
                environment: { PRICE: "$$5", PORT: "22:22" },
                command: "echo $$HOME",
                image: "clowder.internal/a/web:1",
                pull_policy: "never",
            },
            db: { image: "postgres", environment: { PRICE: "$$5", PORT: "22:22" } },
        });
    });

    it("leaves the rest of a file without aliases as written", () => {
        const compose = withBuiltImages(
            "# shop\nservices:\n  web:\n    build: .\n    environment: { VERSION: 1.10 }\n  db: { image: postgres }\n",
            { web: "clowder.internal/a/web:1" },
        );

        expect(compose).toBe(
            "# shop\nservices:\n  web:\n    environment: { VERSION: 1.10 }\n    image: clowder.internal/a/web:1\n    pull_policy: never\n  db: { image: postgres }\n",
        );
    });

    it("overrides an aliased or anchored service without changing the services sharing it", () => {
        const compose = withBuiltImages(
            `
services:
  web: &web { build: ., environment: { VERSION: 1.10 } }
  copy: *web
  worker: { <<: *web, image: worker }
`,
            { web: "clowder.internal/a/web:1", copy: "clowder.internal/a/copy:1" },
        );

        expect(compose).toContain("VERSION: 1.10");
        expect(parse(compose, { merge: true }).services).toEqual({
            web: {
                build: ".",
                environment: { VERSION: 1.1 },
                image: "clowder.internal/a/web:1",
                pull_policy: "never",
            },
            copy: {
                build: ".",
                environment: { VERSION: 1.1 },
                image: "clowder.internal/a/copy:1",
                pull_policy: "never",
            },
            worker: { build: ".", environment: { VERSION: 1.1 }, image: "worker" },
        });
    });

    it.each([
        ["with no alias", ""],
        ["merged elsewhere", "\n  worker: { <<: *web, image: worker }"],
    ])("keeps an overridden anchored service's names prefixed, %s", (_, worker) => {
        const built = withBuiltImages(
            `
services:
  web: &web { build: ., volumes: [data:/data], depends_on: [db] }${worker}
  db: { image: postgres }
volumes:
  data: {}
`,
            { web: "clowder.internal/a/web:1" },
        );

        const { services, volumes } = parse(formatComposeFile(built, "shop").yaml, {
            merge: true,
        });

        expect(volumes).toEqual({ "shop-data": {} });
        expect(services["shop-web"]).toMatchObject({
            volumes: ["shop-data:/data"],
            depends_on: ["shop-db"],
            image: "clowder.internal/a/web:1",
        });

        if (worker)
            expect(services["shop-worker"]).toMatchObject({
                volumes: ["shop-data:/data"],
                depends_on: ["shop-db"],
                image: "worker",
            });
    });

    it("records the build with its variables unresolved, beside the builder's own Compose", () => {
        const spec = buildSpec(
            "services:\n  web:\n    build: { context: ., args: { TOKEN: $TOKEN } }\n  db: { image: postgres }\n",
            { web: "clowder.internal/a/web:1" },
            commit,
            {
                name: "Fast",
                compose: builderCompose({ machine: "m1", runtime: "runsc", cacheGb: 5 }),
            },
        );

        expect(parse(spec)).toMatchObject({
            "x-commit": commit,
            services: {
                web: {
                    build: { context: ".", args: { TOKEN: "$TOKEN" } },
                    image: "clowder.internal/a/web:1",
                },
            },
            "x-builder": {
                name: "Fast",
                services: { buildkit: { runtime: "runsc", "x-machines": "m1" } },
            },
        });
        expect(parse(spec).services.db).toBeUndefined();
    });
});

describe("builderCompose", () => {
    it("sets its own DNS only for a runtime with its own network stack", () => {
        const runc = parse(builderCompose({ machine: "m1", runtime: null, cacheGb: 10 }));

        const gvisor = parse(
            interpolateCompose(
                builderCompose({ machine: "m1", runtime: "runsc", cacheGb: 10 }),
                "",
            ),
        );

        expect(runc.services.buildkit).toMatchObject({
            privileged: true,
            command: ["--oci-worker-gc", "--oci-worker-gc-keepstorage=10000,0,10000"],
            "x-machines": "m1",
        });
        expect(runc.services.buildkit).not.toHaveProperty("runtime");
        expect(runc.services.buildkit).not.toHaveProperty("entrypoint");
        expect(gvisor.services.buildkit.runtime).toBe("runsc");
        expect(gvisor.services.buildkit.entrypoint[2]).toContain('exec buildkitd "$$@"');
    });
});

describe("push targets", () => {
    const machines = [
        { id: "a", name: "one" },
        { id: "b", name: "two" },
    ];

    it("is the first address of the machine's subnet", () => {
        expect(registryAddress("10.210.3.0/24")).toBe("10.210.3.1:51500");
    });

    it.each([
        ["", ["one", "two"]],
        ["x-machines: one", ["one"]],
        ["x-machines: one, b", ["one", "two"]],
        ["x-machines: [two, gone]", ["two"]],
        ["x-machines: gone", []],
    ])("follows %s", (placement, names) => {
        const compose = `services:\n  web:\n    build: .\n    ${placement}\n`;

        expect(serviceMachines(compose, "web", machines).map(({ name }) => name)).toEqual(names);
    });

    it("rejects malicious build.args and Railpack secret names", () => {
        for (const badKey of [
            "FOO,type=file,src=/proc/1/environ,env=",
            "BAD=NAME",
            "1LEADING_DIGIT",
            "BAD-DASH",
        ]) {
            expect(() =>
                composeBuilds(
                    `services:\n  web:\n    build:\n      context: .\n      args:\n        ${JSON.stringify(badKey)}: val\n`,
                ),
            ).toThrow("invalid build argument name");

            expect(() =>
                railpackOptions(".", "/tmp/plan", "cache-key", { [badKey]: "val" }),
            ).toThrow("Invalid build secret name");
        }
    });
});
