import { describe, expect, it } from "vite-plus/test";

import {
    composeEntries,
    gitInput,
    kubernetesTemplates,
    type Template,
} from "../../apps/web/src/lib/components/canvas/controls/add-palette-entries";

const repository = {
    connectionId: "connection",
    repositoryUrl: "https://git.example.com/acme/infrastructure.git",
};

describe("composeEntries", () => {
    it("lists only Compose files, each creating the resource from it", () => {
        const entries = composeEntries(repository, "main", [
            "README.md",
            "umami/compose.yaml",
            "deploy/docker-compose.yml",
            "notcompose.yaml",
        ]);

        expect(entries.map((entry) => entry.label)).toEqual([
            "umami/compose.yaml",
            "deploy/docker-compose.yml",
        ]);
        expect(entries[0]?.target).toEqual({
            create: {
                name: "infrastructure",
                git: { ...repository, branch: "main", path: "umami/compose.yaml" },
            },
        });
    });
});

describe("composeEntries on Kubernetes", () => {
    it("lists YAML files, dotfiles left out, and the directories holding them", () => {
        const entries = composeEntries(
            repository,
            "main",
            ["README.md", ".gitlab-ci.yml", "app.yaml", "k8s/web.yaml", "k8s/db.yml"],
            true,
        );

        expect(entries.map((entry) => entry.label)).toEqual([
            "k8s/",
            "app.yaml",
            "k8s/web.yaml",
            "k8s/db.yml",
        ]);
        expect(entries[0]?.target).toEqual({
            create: {
                name: "infrastructure",
                git: { ...repository, branch: "main", path: "k8s/" },
            },
        });
    });
});

describe("kubernetesTemplates", () => {
    const version = (name: string, kubernetes: boolean) => ({
        version: name,
        services: [],
        secrets: [],
        required: [],
        kubernetes,
    });

    const template = (appId: string, versions: Template["versions"]): Template => ({
        appId,
        type: "compose",
        name: appId,
        description: appId,
        logo: null,
        tags: [],
        resources: {},
        versions,
    });

    it("keeps only the versions a Kubernetes cluster runs, and templates with any", () => {
        expect(
            kubernetesTemplates([
                template("both", [version("2", false), version("1", true)]),
                template("compose", [version("1", false)]),
            ]),
        ).toEqual([template("both", [version("1", true)])]);
    });
});

describe("gitInput", () => {
    it("names the resource after the repository", () => {
        expect(gitInput(repository, "main", ".").name).toBe("infrastructure");
    });
});
