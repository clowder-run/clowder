import { describe, expect, it } from "vite-plus/test";
import {
    deployDays,
    gitProblems,
    gitSignIn,
    repositoryHref,
    repositoryName,
    type GitConnection,
    type GitResource,
} from "../../apps/web/src/lib/components/connections/git";

const connection: GitConnection = {
    id: "connection",
    name: "Forgejo",
    provider: "forgejo",
    serverUrl: "https://git.acme.dev",
    authType: "token",
    account: { id: "1", login: "deploy-bot", name: null },
    repositories: [],
    hasCredentials: true,
    resources: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
};

function resource(
    name: string,
    lastDeploy: Partial<GitResource["lastDeploy"]> | null,
): GitResource {
    return {
        id: name,
        name,
        type: "compose",
        connectionId: connection.id,
        projectId: "project",
        projectName: "Shop",
        environmentId: "project",
        environmentName: "Production",
        repositoryUrl: "https://git.acme.dev/acme/shop.git",
        branch: "main",
        path: "compose.yaml",
        autoDeploy: true,
        lastDeploy: lastDeploy && {
            id: `${name}-deploy`,
            status: "ready",
            error: null,
            commit: null,
            createdAt: new Date(0),
            ...lastDeploy,
        },
    };
}

it("names a repository by its path, wherever it's hosted", () => {
    expect(repositoryName("https://github.com/acme/shop.git")).toBe("acme/shop");
    expect(repositoryName("ssh://git@git.lan:2222/imports/nightly.git")).toBe("imports/nightly");
    expect(repositoryName("git@github.com:acme/shop.git")).toBe("acme/shop");
    expect(repositoryHref("https://github.com/acme/shop.git")).toBe("https://github.com/acme/shop");
    expect(repositoryHref("ssh://git@git.lan/imports/nightly.git")).toBeUndefined();
});

it("says how a connection signs in", () => {
    expect(gitSignIn(connection)).toBe("Access token");
    expect(gitSignIn({ ...connection, authType: "oauth" })).toBe("OAuth");
    expect(gitSignIn({ ...connection, serverUrl: "ssh://git.lan" })).toBe("SSH key");
    expect(gitSignIn({ ...connection, hasCredentials: false })).toBe("No credentials");
});

describe("problems", () => {
    it("offers what fixes a refused sign-in", () => {
        const [token] = gitProblems(connection, "refused", [], "?edit");
        const [oauth] = gitProblems({ ...connection, authType: "oauth" }, "refused", [], "?edit");

        expect(token!.action).toEqual({ label: "Replace token", href: "?edit" });
        expect(oauth!.action).toEqual({ label: "Reconnect", href: "?edit" });
        expect(gitProblems(connection, "unreachable", [], "?edit")).toHaveLength(1);
    });

    it("lists failed deployments with the first line of their error, and nothing that works", () => {
        const resources = [
            resource("api", { status: "failed", error: "Image not found\nat step 3" }),
            resource("web", {}),
            resource("new", null),
        ];

        expect(gitProblems(connection, "works", resources, "?edit")).toEqual([
            {
                level: "error",
                title: "api failed to deploy",
                detail: "Image not found",
                action: { label: "Open log", href: "/deployments/api-deploy" },
            },
        ]);
        expect(gitProblems(connection, undefined, resources.slice(1), "?edit")).toEqual([]);
    });
});

it("adds deployments up to the viewer's own days, busiest repository first", () => {
    const now = new Date(2026, 11, 24, 9, 30);

    const [shop, docs, old] = ["shop", "docs", "old"].map(
        (name) => `https://github.com/acme/${name}.git`,
    );

    const deploy = (repositoryUrl: string, at: Date, count = 1, failed = 0) => ({
        repositoryUrl,
        at,
        count,
        failed,
    });

    const { days, rows, total } = deployDays(
        // Two resources of one repository are one row.
        [docs!, shop!, shop!],
        [
            deploy(shop!, new Date(2026, 11, 24, 0, 0), 2, 1),
            deploy(shop!, new Date(2026, 11, 24, 9, 15)),
            // A quarter of an hour before midnight is still the day before.
            deploy(shop!, new Date(2026, 11, 23, 23, 45)),
            // A repository its resource has left since still counts, while it's in these days.
            deploy(old!, new Date(2026, 11, 20, 12, 0), 2),
            // The server sends a little more than seven days.
            deploy(shop!, new Date(2026, 11, 17, 23, 45), 9),
            deploy("https://github.com/acme/older.git", new Date(2026, 11, 17, 12, 0)),
        ],
        now,
    );

    expect(days.map((day) => day.getDate())).toEqual([18, 19, 20, 21, 22, 23, 24]);
    expect(rows.map(({ name }) => name)).toEqual(["acme/shop", "acme/old", "acme/docs"]);
    expect(rows[0]!.cells.map(({ count }) => count)).toEqual([0, 0, 0, 0, 0, 1, 3]);
    expect(rows[0]!.cells.at(-1)!.failed).toBe(1);
    expect(total).toBe(6);
});
