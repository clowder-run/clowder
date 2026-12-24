<script lang="ts">
    import { page } from "$app/state";
    import { orpc } from "$lib/api/orpc";
    import BucketLimitDialog from "$lib/components/s3/bucket-limit-dialog.svelte";
    import BucketsTable from "$lib/components/s3/buckets-table.svelte";
    import DeleteConnectionDialog from "$lib/components/s3/delete-s3-connection-dialog.svelte";
    import S3ConnectionDialog from "$lib/components/s3/s3-connection-dialog.svelte";
    import {
        announceS3Test,
        testS3Connection,
    } from "$lib/components/s3/s3-test";
    import { s3Problems } from "$lib/components/s3/s3";
    import StorageMap from "$lib/components/s3/storage-map.svelte";
    import AttentionList from "$lib/components/shared/attention-list.svelte";
    import HardDrive from "$lib/components/shared/hard-drive-icon.svelte";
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
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { ago } from "$lib/format";
    import {
        bucketJobPollInterval,
        s3TestPollInterval,
        savedS3Connection,
    } from "$lib/s3";
    import { s3Providers } from "@clowder/s3/providers";
    import { ORPCError } from "@orpc/client";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { parseAsString, useQueryStates } from "nuqs-svelte";
    import ArrowLeft from "phosphor-svelte/lib/ArrowLeftIcon";
    import Ellipsis from "phosphor-svelte/lib/DotsThreeIcon";
    import Trash from "phosphor-svelte/lib/TrashIcon";

    const connectionId = $derived(page.params.connectionId ?? "");

    const view = useQueryStates(
        { dialog: parseAsString, bucket: parseAsString },
        { shallow: true, scroll: false },
    );

    const connectionQuery = createQuery(() => ({
        ...orpc.s3.get.queryOptions({
            input: { connectionId },
            enabled: Boolean(connectionId),
        }),
        refetchInterval: ({ state: { data } }) =>
            data
                ? s3TestPollInterval(data.lastTestedAt) ||
                  (data.buckets
                      .map(({ status }) =>
                          bucketJobPollInterval(status),
                      )
                      .find(Boolean) ??
                      false)
                : false,
    }));

    const connection = $derived(connectionQuery.data);

    const testState = createMutation(testS3Connection);

    const now = Date.now();

    const limited = $derived(
        view.dialog.current === "limit"
            ? connection?.buckets.find(
                  ({ resourceId }) =>
                      resourceId === view.bucket.current,
              )
            : undefined,
    );

    const problems = $derived(
        connection
            ? s3Problems(
                  connection,
                  "?dialog=edit",
                  ({ resourceId }) =>
                      `?dialog=limit&bucket=${resourceId}`,
              )
            : [],
    );

    const tests = {
        success: { value: "Works", variant: "success" },
        failure: { value: "Failed", variant: "error" },
    } as const;

    const summary = $derived.by((): SummaryRow[] => {
        if (!connection) return [];

        const { scopedKeys, enforcedQuota } =
            s3Providers[connection.provider];

        const { accountId, bucket, lastTestedAt, lastTestStatus } =
            connection;

        return [
            accountId
                ? { label: "Account", value: accountId, mono: true }
                : {
                      label: "Endpoint",
                      value: new URL(connection.endpoint).host,
                      mono: true,
                  },
            ...(connection.provider === "generic"
                ? [
                      {
                          label: "Region",
                          value: connection.region,
                          mono: true,
                      },
                  ]
                : []),
            ...(bucket
                ? [{ label: "Only for", value: bucket, mono: true }]
                : []),
            {
                label: "Bucket keys",
                value: scopedKeys ? "One per bucket" : "Shared",
            },
            {
                label: "Limits",
                value: enforcedQuota
                    ? "Enforced"
                    : "Shown, not enforced",
            },
            {
                label: lastTestedAt
                    ? `Tested ${ago(lastTestedAt, now)}`
                    : "Not tested yet",
                ...(lastTestStatus && tests[lastTestStatus]),
                action: {
                    label: "Test",
                    loading: testState.isPending,
                    run: () =>
                        testState.mutate(
                            savedS3Connection(connection),
                            announceS3Test,
                        ),
                },
            },
        ];
    });

    function close() {
        void view.set({ dialog: null, bucket: null });
    }
</script>

<svelte:head>
    <title>{connection?.name ?? "S3 connection"} / Clowder</title>
</svelte:head>

<div class="w-full min-w-0 pt-4">
    {#if connectionQuery.isError && connectionQuery.error instanceof ORPCError && connectionQuery.error.code === "NOT_FOUND"}
        <Empty framed>
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <HardDrive aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>S3 connection not found</EmptyTitle>
                <EmptyDescription>
                    It may have been deleted or belong to another
                    organization.
                </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
                <Button size="sm" href="/s3">
                    <ArrowLeft class="size-4" aria-hidden="true" />
                    Back to S3 connections
                </Button>
            </EmptyContent>
        </Empty>
    {:else if connectionQuery.isError}
        <Alert variant="error">
            <AlertDescription>
                Unable to load the connection: {connectionQuery.error
                    .message}
            </AlertDescription>
            <AlertAction>
                <Button
                    size="sm"
                    variant="outline"
                    loading={connectionQuery.isFetching}
                    onclick={() => void connectionQuery.refetch()}
                >
                    Retry
                </Button>
            </AlertAction>
        </Alert>
    {:else if !connection}
        <Skeleton loading label="Loading connection">
            <div
                class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_19rem]"
            >
                <Card class="min-h-96">
                    <CardPanel class="p-5">
                        <h2 class="font-semibold">Buckets</h2>
                        <p class="mt-2 text-sm">
                            Name, resource and stored files
                        </p>
                    </CardPanel>
                </Card>
                <Card class="min-h-60">
                    <CardPanel class="p-5">
                        <h2 class="font-semibold">Storage</h2>
                        <p class="mt-2 text-sm">
                            What fills this connection
                        </p>
                    </CardPanel>
                </Card>
            </div>
        </Skeleton>
    {:else}
        <div class="@container">
            <div
                class="grid grid-cols-1 gap-4 @4xl:grid-cols-[minmax(0,1fr)_19rem]"
            >
                <div
                    class="min-w-0 space-y-4 @max-5xl:[&_:is(td,th)]:px-3"
                >
                    <AttentionList items={problems} />
                    <BucketsTable
                        {connection}
                        onlimit={({ resourceId }) =>
                            void view.set({
                                dialog: "limit",
                                bucket: resourceId,
                            })}
                    />
                </div>
                <div class="min-w-0 space-y-4">
                    <StorageMap buckets={connection.buckets} />
                    <SummaryCard title="Connection" rows={summary}>
                        {#snippet actions()}
                            <span class="flex items-center gap-1">
                                <Button
                                    size="xs"
                                    variant="outline"
                                    onclick={() =>
                                        void view.set({
                                            dialog: "edit",
                                        })}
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
                                            variant="destructive"
                                            onclick={() =>
                                                void view.set({
                                                    dialog: "delete",
                                                })}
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
                </div>
            </div>
        </div>

        <S3ConnectionDialog
            {connection}
            bind:open={
                () => view.dialog.current === "edit",
                (open) => {
                    if (!open) close();
                }
            }
        />
        <DeleteConnectionDialog
            connection={{
                ...connection,
                buckets: connection.buckets.length,
            }}
            bind:open={
                () => view.dialog.current === "delete",
                (open) => {
                    if (!open) close();
                }
            }
        />
        <BucketLimitDialog
            projectId={limited?.projectId ?? ""}
            resourceId={limited?.resourceId ?? ""}
            bucket={limited && {
                ...limited,
                enforcedQuota:
                    s3Providers[connection.provider].enforcedQuota,
            }}
            bind:open={
                () => limited !== undefined,
                (open) => {
                    if (!open) close();
                }
            }
        />
    {/if}
</div>
