<!-- What deploys from a connection: which repository, what was last deployed and how it picks up pushes. -->
<script lang="ts">
    import { resourceHref } from "$lib/api/hrefs";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Empty,
        EmptyDescription,
        EmptyHeader,
    } from "$lib/components/ui/empty";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import {
        Table,
        TableBody,
        TableCell,
        TableHead,
        TableHeader,
        TableRow,
    } from "$lib/components/ui/table";
    import { ago } from "$lib/format";
    import BookOpen from "phosphor-svelte/lib/BookOpenIcon";
    import Cube from "phosphor-svelte/lib/CubeIcon";
    import GitBranch from "phosphor-svelte/lib/GitBranchIcon";
    import GitCommit from "phosphor-svelte/lib/GitCommitIcon";
    import Rocket from "phosphor-svelte/lib/RocketIcon";
    import { repositoryName, type GitResource } from "./git";
    import GitResourceTile from "./git-resource-tile.svelte";

    let {
        resources,
        stopped,
    }: {
        resources: GitResource[];
        /** The connection doesn't work, so no push gets through. */
        stopped: boolean;
    } = $props();

    const now = Date.now();

    // Without room for them, a resource and its last deploy are what counts.
    const wide = "@max-xl:hidden";

    const columns = [
        { label: "Resource", icon: Cube, class: "" },
        { label: "Repository", icon: BookOpen, class: wide },
        { label: "Last deploy", icon: GitCommit, class: "" },
        { label: "Deploys", icon: Rocket, class: wide },
    ];

    const speeds = {
        webhook: {
            label: "Right away",
            variant: "success",
            title: "A webhook tells Clowder about every push",
        },
        poll: {
            label: "Within a minute",
            variant: "secondary",
            title: "Clowder checks the branch every minute",
        },
        manual: {
            label: "By hand",
            variant: "secondary",
            title: "Auto deploy is off",
        },
        stopped: {
            label: "Stopped",
            variant: "error",
            title: "The connection doesn't work",
        },
    } as const;
</script>

<Frame class="@container min-w-0">
    <FrameHeader class="flex-row items-center px-2.5 py-3">
        <FrameTitle class="flex items-center gap-2">
            Resources
            <Badge variant="secondary">{resources.length}</Badge>
        </FrameTitle>
    </FrameHeader>
    {#if resources.length}
        <Table variant="card">
            <TableHeader>
                <TableRow>
                    {#each columns as { label, icon: Icon, class: className } (label)}
                        <TableHead class={className}>
                            <span
                                class="inline-flex items-center gap-1.5"
                            >
                                <Icon
                                    class="size-3.5 opacity-70"
                                    aria-hidden="true"
                                />
                                {label}
                            </span>
                        </TableHead>
                    {/each}
                </TableRow>
            </TableHeader>
            <TableBody>
                {#each resources as resource (resource.id)}
                    {@const { lastDeploy } = resource}
                    {@const speed =
                        speeds[
                            stopped && resource.deploys !== "manual"
                                ? "stopped"
                                : resource.deploys
                        ]}
                    <TableRow>
                        <!-- Every name gives way a little before the table has to scroll. -->
                        <TableCell class="min-w-36 whitespace-normal">
                            <span class="flex items-center gap-2.5">
                                <GitResourceTile
                                    as="span"
                                    {resource}
                                />
                                <span class="min-w-0">
                                    <span
                                        class="flex flex-wrap items-center gap-x-2 leading-5"
                                    >
                                        <a
                                            class="line-clamp-1 font-medium wrap-anywhere hover:underline"
                                            title={resource.name}
                                            href={resourceHref(
                                                resource.projectId,
                                                resource.id,
                                                resource.environmentId,
                                            )}
                                        >
                                            {resource.name}
                                        </a>
                                        {#if lastDeploy?.status === "failed"}
                                            <Badge variant="error">
                                                Failed
                                            </Badge>
                                        {/if}
                                    </span>
                                    <span
                                        class="line-clamp-1 text-xs leading-5 wrap-anywhere text-muted-foreground"
                                    >
                                        {resource.projectName}
                                        {#if resource.environmentId !== resource.projectId}
                                            / {resource.environmentName}
                                        {/if}
                                    </span>
                                </span>
                            </span>
                        </TableCell>
                        <TableCell
                            class="min-w-32 whitespace-normal {wide}"
                        >
                            <span
                                class="line-clamp-1 leading-5 wrap-anywhere"
                                title={resource.repositoryUrl}
                            >
                                {repositoryName(
                                    resource.repositoryUrl,
                                )}
                            </span>
                            <span
                                class="flex items-center gap-1 text-xs leading-5 text-muted-foreground"
                            >
                                <GitBranch
                                    class="size-3 shrink-0"
                                    aria-hidden="true"
                                />
                                <span
                                    class="max-w-24 shrink-0 truncate"
                                    title={resource.branch}
                                >
                                    {resource.branch}
                                </span>
                                {#if resource.path !== "."}
                                    <span
                                        class="ms-1.5 line-clamp-1 wrap-anywhere"
                                        title={resource.path}
                                    >
                                        {resource.path}
                                    </span>
                                {/if}
                            </span>
                        </TableCell>
                        <TableCell class="min-w-40 whitespace-normal">
                            {#if lastDeploy}
                                {@const { commit } = lastDeploy}
                                <a
                                    class="line-clamp-1 leading-5 wrap-anywhere hover:underline"
                                    title={commit?.message}
                                    href="/deployments/{lastDeploy.id}"
                                >
                                    {commit?.message.split("\n")[0] ||
                                        "Deployed by hand"}
                                </a>
                                <span
                                    class="block text-xs leading-5 text-muted-foreground"
                                >
                                    {#if commit}
                                        <span class="me-1 font-mono">
                                            {commit.sha.slice(0, 7)}
                                        </span>
                                    {/if}
                                    {ago(lastDeploy.createdAt, now)}
                                </span>
                            {:else}
                                <span class="text-muted-foreground">
                                    Never
                                </span>
                            {/if}
                        </TableCell>
                        <TableCell class={wide}>
                            <Badge
                                variant={speed.variant}
                                title={speed.title}
                            >
                                {speed.label}
                            </Badge>
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
    {:else}
        <FramePanel class="p-0">
            <Empty class="p-8 md:py-8">
                <EmptyHeader>
                    <EmptyDescription>
                        Nothing deploys from this connection yet.
                    </EmptyDescription>
                </EmptyHeader>
            </Empty>
        </FramePanel>
    {/if}
</Frame>
