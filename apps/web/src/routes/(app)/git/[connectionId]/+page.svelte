<script lang="ts">
    import { page } from "$app/state";
    import { orpc } from "$lib/api/orpc";
    import GitDeployDays from "$lib/components/connections/git-deploy-days.svelte";
    import GitDialogs, {
        openGitDialog,
    } from "$lib/components/connections/git-dialogs.svelte";
    import GitRepositoriesTable from "$lib/components/connections/git-repositories-table.svelte";
    import GitResourcesTable from "$lib/components/connections/git-resources-table.svelte";
    import { gitStatusOptions } from "$lib/components/connections/git-status-badge.svelte";
    import GitWebhookDialog from "$lib/components/connections/git-webhook-dialog.svelte";
    import {
        gitProblems,
        gitSignIn,
    } from "$lib/components/connections/git";
    import { testGitConnection } from "$lib/components/connections/test-git-connection";
    import AttentionList from "$lib/components/shared/attention-list.svelte";
    import SummaryCard, {
        type SummaryRow,
    } from "$lib/components/shared/summary-card.svelte";
    import {
        Alert,
        AlertAction,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import { Card, CardPanel } from "$lib/components/ui/card";
    import {
        Empty,
        EmptyContent,
        EmptyDescription,
        EmptyHeader,
        EmptyMedia,
        EmptyTitle,
    } from "$lib/components/ui/empty";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuSeparator,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { connectionDialogUrl } from "$lib/params/git-query-params";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { parseAsString, useQueryState } from "nuqs-svelte";
    import ArrowLeft from "phosphor-svelte/lib/ArrowLeftIcon";
    import Ellipsis from "phosphor-svelte/lib/DotsThreeIcon";
    import GitBranch from "phosphor-svelte/lib/GitBranchIcon";
    import Plugs from "phosphor-svelte/lib/PlugsConnectedIcon";
    import Trash from "phosphor-svelte/lib/TrashIcon";

    const connectionId = $derived(page.params.connectionId ?? "");

    const dialog = useQueryState(
        "dialog",
        parseAsString.withOptions({ shallow: true, scroll: false }),
    );

    const connectionsQuery = createQuery(() =>
        orpc.connections.list.queryOptions(),
    );

    const connection = $derived(
        connectionsQuery.data?.connections.find(
            ({ id }) => id === connectionId,
        ),
    );

    const statusQuery = createQuery(() => ({
        ...gitStatusOptions(connectionId),
        enabled: connection !== undefined,
    }));

    const resourcesQuery = createQuery(() =>
        orpc.connections.listResources.queryOptions(),
    );

    const activityQuery = createQuery(() =>
        orpc.connections.getActivity.queryOptions({
            input: { connectionId },
            enabled: connection !== undefined,
        }),
    );

    const testState = createMutation(testGitConnection);

    const resources = $derived(
        (resourcesQuery.data ?? []).filter(
            (resource) => resource.connectionId === connectionId,
        ),
    );

    const status = $derived(statusQuery.data?.status);

    const problems = $derived(
        connection
            ? gitProblems(
                  connection,
                  status,
                  resources,
                  connectionDialogUrl(
                      page.url,
                      "edit-connection",
                      connection.id,
                  ),
              )
            : [],
    );

    const summary = $derived.by((): SummaryRow[] => {
        if (!connection) return [];

        const { account, provider, serverUrl } = connection;

        return [
            ...(account
                ? [{ label: "Account", value: account.login }]
                : []),
            {
                label: "Server",
                value: serverUrl.replace(/^[a-z]+:\/\//u, ""),
                mono: true,
            },
            { label: "Signs in with", value: gitSignIn(connection) },
            // A generic server has no pull requests to preview.
            ...(provider === "generic"
                ? []
                : [
                      {
                          label: "Previews",
                          value: activityQuery.isError
                              ? "Unavailable"
                              : activityQuery.data &&
                                (activityQuery.data.previews
                                    ? `${activityQuery.data.previews} open`
                                    : "None open"),
                      },
                  ]),
            {
                label: "Push webhook",
                action: {
                    label: "Show",
                    run: () => void dialog.set("webhook"),
                },
            },
        ];
    });
</script>

<svelte:head>
    <title>{connection?.name ?? "Git connection"} / Clowder</title>
</svelte:head>

<div class="w-full min-w-0 pt-4">
    <GitDialogs />
    {#if connectionsQuery.isError}
        <Alert variant="error">
            <AlertDescription>
                Unable to load the connection: {connectionsQuery.error
                    .message}
            </AlertDescription>
            <AlertAction>
                <Button
                    size="sm"
                    variant="outline"
                    loading={connectionsQuery.isFetching}
                    onclick={() => void connectionsQuery.refetch()}
                >
                    Retry
                </Button>
            </AlertAction>
        </Alert>
    {:else if connectionsQuery.isPending || (connection && resourcesQuery.isPending)}
        <Skeleton loading label="Loading connection">
            <div
                class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_19rem]"
            >
                <Card class="min-h-96">
                    <CardPanel class="p-5">
                        <h2 class="font-semibold">Resources</h2>
                        <p class="mt-2 text-sm">
                            Name, repository and last deploy
                        </p>
                    </CardPanel>
                </Card>
                <Card class="min-h-60">
                    <CardPanel class="p-5">
                        <h2 class="font-semibold">Connection</h2>
                        <p class="mt-2 text-sm">Account and server</p>
                    </CardPanel>
                </Card>
            </div>
        </Skeleton>
    {:else if !connection}
        <Empty framed>
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <GitBranch aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>Git connection not found</EmptyTitle>
                <EmptyDescription>
                    It may have been deleted or belong to another
                    organization.
                </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
                <Button size="sm" href="/git">
                    <ArrowLeft class="size-4" aria-hidden="true" />
                    Back to Git connections
                </Button>
            </EmptyContent>
        </Empty>
    {:else}
        <div class="@container">
            <div
                class="grid grid-cols-1 gap-4 @4xl:grid-cols-[minmax(0,1fr)_19rem]"
            >
                <div
                    class="min-w-0 space-y-4 @max-5xl:[&_:is(td,th)]:px-3"
                >
                    <AttentionList items={problems} />
                    {#if resourcesQuery.isError}
                        <Alert variant="error">
                            <AlertDescription>
                                Unable to load its resources: {resourcesQuery
                                    .error.message}
                            </AlertDescription>
                            <AlertAction>
                                <Button
                                    size="sm"
                                    variant="outline"
                                    loading={resourcesQuery.isFetching}
                                    onclick={() =>
                                        void resourcesQuery.refetch()}
                                >
                                    Retry
                                </Button>
                            </AlertAction>
                        </Alert>
                    {:else}
                        <GitResourcesTable
                            {resources}
                            stopped={status !== undefined &&
                                status !== "works"}
                        />
                    {/if}
                    <GitRepositoriesTable
                        {connectionId}
                        generic={connection.provider === "generic"}
                    />
                </div>
                <div class="min-w-0 space-y-4">
                    <SummaryCard title="Connection" rows={summary}>
                        {#snippet actions()}
                            <span class="flex items-center gap-1">
                                <Button
                                    size="xs"
                                    variant="outline"
                                    onclick={() =>
                                        openGitDialog(
                                            "edit-connection",
                                            connectionId,
                                        )}
                                >
                                    Edit
                                </Button>
                                <Menu>
                                    <MenuTrigger
                                        class={[
                                            buttonVariants({
                                                variant: "ghost",
                                                size: "icon-xs",
                                            }),
                                            "text-muted-foreground",
                                        ]}
                                        aria-label="Connection actions"
                                    >
                                        <Ellipsis
                                            aria-hidden="true"
                                        />
                                    </MenuTrigger>
                                    <MenuPopup align="end">
                                        <MenuItem
                                            disabled={testState.isPending}
                                            onclick={() =>
                                                testState.mutate({
                                                    connectionId,
                                                })}
                                        >
                                            <Plugs
                                                aria-hidden="true"
                                            />
                                            Test connection
                                        </MenuItem>
                                        <MenuSeparator />
                                        <MenuItem
                                            variant="destructive"
                                            onclick={() =>
                                                openGitDialog(
                                                    "delete-connection",
                                                    connectionId,
                                                )}
                                        >
                                            <Trash
                                                aria-hidden="true"
                                            />
                                            Delete connection
                                        </MenuItem>
                                    </MenuPopup>
                                </Menu>
                            </span>
                        {/snippet}
                    </SummaryCard>
                    {#if activityQuery.data && (resources.length || activityQuery.data.deploys.length)}
                        <GitDeployDays
                            repositoryUrls={resources.map(
                                ({ repositoryUrl }) => repositoryUrl,
                            )}
                            deploys={activityQuery.data.deploys}
                        />
                    {/if}
                </div>
            </div>
        </div>

        <GitWebhookDialog
            {connectionId}
            bind:open={
                () => dialog.current === "webhook",
                (open) => void dialog.set(open ? "webhook" : null)
            }
        />
    {/if}
</div>
