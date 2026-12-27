import { s3ProviderIcons } from "$lib/components/s3/provider-icon.svelte";
import Box from "$lib/lunicons/CubeIcon.svelte";
import Container from "$lib/lunicons/PackageIcon.svelte";
import Database from "$lib/lunicons/DatabaseIcon.svelte";
import FileCode from "$lib/lunicons/FileCodeIcon.svelte";
import FileCog from "$lib/lunicons/FileGearIcon.svelte";
import GitBranch from "$lib/lunicons/BranchIcon.svelte";
import BucketIcon from "$lib/lunicons/BucketIcon.svelte";
import HardDrive from "$lib/lunicons/HardDriveIcon.svelte";
import Layers from "$lib/lunicons/LayersIcon.svelte";
import Settings from "$lib/lunicons/SettingsIcon.svelte";
import SquareTerminal from "$lib/lunicons/TerminalIcon.svelte";
import { dockerHubLogoUrl, dockerHubRepository } from "@clowder/api/docker-hub";
import { parseImageReference } from "@clowder/api/image-reference";
import type { AppRouterClient } from "@clowder/api/routers/index";
import { gitProviderServerUrls } from "@clowder/api/git/providers";
import { s3Providers } from "@clowder/s3/providers";
import type { Component } from "svelte";

import type { VolumeTarget } from "../graph";
import { imageCompose, imageServiceName } from "./docker-image";

export const addPages = [
    "root",
    "git",
    "database",
    "template",
    "docker",
    "bucket",
    "volume",
    "config",
] as const;

export type AddPage = (typeof addPages)[number];

export type CreateInput = Omit<
    Parameters<AppRouterClient["resources"]["createResource"]>[0],
    "projectId"
>;

export type Template = Awaited<ReturnType<AppRouterClient["resources"]["listTemplates"]>>[number];

type GitConnection = Awaited<
    ReturnType<AppRouterClient["connections"]["list"]>
>["connections"][number];

type Repository = Awaited<
    ReturnType<AppRouterClient["connections"]["getRepositories"]>
>["repositories"][number];

/** A repository being added before its branch or Compose file is known. */
// `connectionId` is null for a public repository, read without credentials.
export type GitRepository = { connectionId: string | null; repositoryUrl: string };

type S3Connection = Awaited<ReturnType<AppRouterClient["s3"]["list"]>>[number];

type DockerHubResult = Awaited<
    ReturnType<AppRouterClient["resources"]["searchDockerImages"]>
>[number];

export type Entry = {
    id: string;
    label: string;
    description: string | undefined;
    logo: string | null;
    icon: Component;
    /** A Git provider's logo instead of `icon`. */
    provider: string | undefined;
    /** A palette sub-page, a page to open, or a resource to add to the canvas. */
    target:
        | { page: AddPage }
        | { href: string }
        | { create: CreateInput }
        | { repository: GitRepository }
        | { template: Template }
        | { bucket: { connectionId: string } }
        | { volumeService: VolumeTarget }
        | { dialog: "sandbox" }
        /** A Docker image to run on Kubernetes, configured in a dialog first. */
        | { workload: string };
};

export const pageTitles: Record<AddPage, string> = {
    root: "",
    git: "Git Repository",
    database: "Database",
    template: "Template",
    docker: "Docker Image",
    bucket: "Bucket",
    volume: "Volume",
    config: "Config",
};

export const pagePlaceholders: Record<AddPage, string> = {
    root: "What would you like to create?",
    git: "Search repositories or paste a public URL...",
    database: "Choose a database...",
    template: "Search templates...",
    docker: "traefik/whoami",
    bucket: "Choose an S3 connection...",
    volume: "Service to attach volume to",
    config: "Service to attach config to",
};

export function volumeTargetKey(target: VolumeTarget) {
    return `${target.resourceId}:${target.service}`;
}

function pageEntry(id: AddPage, label: string, icon: Component): Entry {
    return {
        id,
        label,
        description: undefined,
        logo: null,
        icon,
        provider: undefined,
        target: { page: id },
    };
}

/** The first page. Volumes and configs need a service to attach to. */
export function rootEntries(hasVolumeTargets: boolean): Entry[] {
    return [
        pageEntry("git", "Git Repository", GitBranch),
        pageEntry("database", "Database", Database),
        pageEntry("template", "Template", Layers),
        pageEntry("docker", "Docker Image", Container),
        ...(hasVolumeTargets
            ? [pageEntry("volume", "Volume", HardDrive), pageEntry("config", "Config", FileCog)]
            : []),
        pageEntry("bucket", "Bucket", BucketIcon),
        {
            id: "sandbox",
            label: "Sandbox",
            description: undefined,
            logo: null,
            icon: SquareTerminal,
            provider: undefined,
            target: { dialog: "sandbox" },
        },
        {
            id: "empty",
            label: "Empty Service",
            description: undefined,
            logo: null,
            icon: FileCode,
            provider: undefined,
            target: { create: { name: "Empty Service" } },
        },
    ];
}

/**
 * The first page on a Kubernetes cluster: manifests from Git, a database template, an image or
 * written by hand, and buckets. No other template has a `k8s.yaml` yet, so there is no Template page.
 */
export function kubernetesRootEntries(): Entry[] {
    return [
        pageEntry("git", "Git Repository", GitBranch),
        pageEntry("database", "Database", Database),
        pageEntry("docker", "Docker Image", Container),
        pageEntry("bucket", "Bucket", BucketIcon),
        {
            id: "empty",
            label: "Empty Manifests",
            description: undefined,
            logo: null,
            icon: FileCode,
            provider: undefined,
            target: { create: { name: "Manifests", type: "manifests", manifests: "" } },
        },
    ];
}

/** The templates a Kubernetes cluster can create, with only the versions it can run. */
export function kubernetesTemplates(templates: Template[]): Template[] {
    return templates.flatMap((template) => {
        const versions = template.versions.filter((version) => version.kubernetes);

        return versions.length ? [{ ...template, versions }] : [];
    });
}

/** Databases on the database page, every other template on the template page. */
export function templateEntries(templates: Template[], databases: boolean): Entry[] {
    return templates.flatMap((template): Entry[] =>
        (template.type === "database") === databases
            ? [
                  {
                      id: template.appId,
                      label: template.name,
                      description: databases ? undefined : template.description,
                      logo: template.logo,
                      icon: Box,
                      provider: undefined,
                      target: { template },
                  },
              ]
            : [],
    );
}

/** Railway lists every repository it can reach; here that is every connection's. */
export function gitEntries(
    connections: { connection: GitConnection; repositories: Repository[] }[],
    query: string,
): Entry[] {
    return [
        ...publicRepositoryEntries(query.trim()),
        {
            id: "configure",
            label: "Configure Git Connections",
            description: undefined,
            logo: null,
            icon: Settings,
            provider: undefined,
            target: { href: "/git" },
        },
        ...connections.flatMap(({ connection, repositories }) =>
            repositories.map((repository): Entry => ({
                id: `${connection.id}/${repository.url}`,
                label: repository.name,
                description: connection.name,
                logo: null,
                icon: GitBranch,
                provider: connection.provider,
                // Without a known default branch, the palette asks for one. Quick creation deploys
                // the root: its Compose file, else its Dockerfile, else Railpack.
                target: repository.defaultBranch
                    ? {
                          create: gitInput(
                              { connectionId: connection.id, repositoryUrl: repository.url },
                              repository.defaultBranch,
                              ".",
                          ),
                      }
                    : {
                          repository: {
                              connectionId: connection.id,
                              repositoryUrl: repository.url,
                          },
                      },
            })),
        ),
    ];
}

// The names the API resolves a directory to.
const composeFileNames = new Set([
    "compose.yaml",
    "compose.yml",
    "docker-compose.yml",
    "docker-compose.yaml",
]);

export function gitInput(repository: GitRepository, branch: string, path: string): CreateInput {
    const name = repository.repositoryUrl
        .split("/")
        .at(-1)
        ?.replace(/\.git$/u, "");

    return {
        name: name || repository.repositoryUrl,
        git: { ...repository, branch, path },
    };
}

/** YAML files, dotfiles left out, and the directories holding them, which deploy all of theirs. */
function manifestPaths(files: string[]) {
    const yaml = files.filter((path) => /^[^.].*\.ya?ml$/iu.test(path.split("/").at(-1) ?? ""));

    const directories = yaml.flatMap((path) =>
        path.includes("/") ? [`${path.slice(0, path.lastIndexOf("/"))}/`] : [],
    );

    return [...new Set(directories), ...yaml];
}

// `Dockerfile`, `web.Dockerfile` or `Dockerfile.prod`.
const dockerfileName = /^(?:.+\.)?Dockerfile(?:\..+)?$/iu;

/**
 * What to deploy from the repository: on Kubernetes its manifests; otherwise its root, which builds
 * with its Dockerfile or Railpack, then its Compose files and Dockerfiles.
 */
export function composeEntries(
    repository: GitRepository,
    branch: string,
    files: string[],
    kubernetes = false,
): Entry[] {
    const paths = kubernetes
        ? manifestPaths(files)
        : [
              // Not `.`, which comes back here when Compose files sit deeper.
              "./",
              ...files.filter((path) => composeFileNames.has(path.split("/").at(-1) ?? "")),
              ...files.filter((path) => dockerfileName.test(path.split("/").at(-1) ?? "")),
          ];

    return paths.map((path) => ({
        id: path,
        label: path === "./" ? "Repository root" : path,
        description: undefined,
        logo: null,
        icon: Layers,
        provider: undefined,
        target: { create: gitInput(repository, branch, path) },
    }));
}

export function bucketEntries(connections: S3Connection[]): Entry[] {
    return [
        ...connections.map((connection): Entry => ({
            id: connection.id,
            label: connection.name,
            description: s3Providers[connection.provider].name,
            logo: s3ProviderIcons[connection.provider],
            icon: HardDrive,
            provider: undefined,
            target: { bucket: { connectionId: connection.id } },
        })),
        {
            id: "configure",
            label: "Configure S3 Connections",
            description: undefined,
            logo: null,
            icon: Settings,
            provider: undefined,
            // Without a connection there is nothing to pick, so go straight to adding one.
            target: {
                href: connections.length === 0 ? "/s3?dialog=create-connection" : "/s3",
            },
        },
    ];
}

export function volumeEntries(targets: VolumeTarget[]): Entry[] {
    return targets.map((target) => ({
        id: volumeTargetKey(target),
        label: target.label,
        description: undefined,
        logo: target.icon,
        icon: Box,
        provider: undefined,
        target: { volumeService: target },
    }));
}

function imageEntry(
    reference: string,
    description: string | undefined,
    logo: string | null,
    kubernetes: boolean,
): Entry {
    return {
        id: `image:${reference}`,
        label: reference,
        description,
        logo,
        icon: Container,
        provider: undefined,
        target: kubernetes
            ? { workload: reference }
            : {
                  create: {
                      name: imageServiceName(reference),
                      compose: imageCompose(reference),
                      logoImage: reference,
                  },
              },
    };
}

/** Docker Hub's `library/postgres` is searched as `postgres`; other registries aren't searched. */
export function dockerHubSearchTerm(image: string) {
    return parseImageReference(image) ? dockerHubRepository(image) : null;
}

/** What was typed comes first, then Docker Hub's other matches. */
export function dockerEntries(
    image: string,
    results: DockerHubResult[],
    kubernetes = false,
): Entry[] {
    if (!parseImageReference(image)) return [];

    const repository = dockerHubRepository(image);

    return [
        imageEntry(image, undefined, repository ? dockerHubLogoUrl(repository) : null, kubernetes),
        ...(repository ? results : []).flatMap((result) =>
            dockerHubRepository(result.image) === repository
                ? []
                : [
                      imageEntry(
                          result.image,
                          result.description ?? undefined,
                          result.logo,
                          kubernetes,
                      ),
                  ],
        ),
    ];
}

export function templateInput(template: Template, variables: Record<string, string>): CreateInput {
    return {
        name: template.name,
        template: {
            appId: template.appId,
            version: template.versions[0]?.version ?? "",
            variables,
        },
    };
}

/** An HTTPS repository URL typed into the search, read without a connection. */
function publicRepositoryEntries(url: string): Entry[] {
    if (!/^https:\/\/[^\s/]+\/\S+$/u.test(url)) return [];

    return [
        {
            id: `public/${url}`,
            label: url,
            description: "Public repository",
            logo: null,
            icon: GitBranch,
            // The forge's logo when it's a known public instance, like github.com.
            provider:
                Object.entries(gitProviderServerUrls).find(([, server]) =>
                    url.startsWith(`${server}/`),
                )?.[0] ?? "generic",
            // Its default branch is unknown, so the palette asks for one.
            target: { repository: { connectionId: null, repositoryUrl: url } },
        },
    ];
}
