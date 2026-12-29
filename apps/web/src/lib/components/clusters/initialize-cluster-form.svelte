<script lang="ts">
    import {
        Alert,
        AlertDescription,
        AlertTitle,
    } from "$lib/components/ui/alert";
    import {
        Field,
        FieldDescription,
    } from "$lib/components/ui/field";
    import {
        InputGroup,
        InputGroupAddon,
        InputGroupInput,
    } from "$lib/components/ui/input-group";
    import { Label } from "$lib/components/ui/label";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { orpc, queryClient } from "$lib/api/orpc";
    import Info from "$lib/lunicons/InfoIcon.svelte";
    import Server from "$lib/lunicons/ServerIcon.svelte";
    import ShieldCheck from "$lib/lunicons/ShieldCheckIcon.svelte";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { watch } from "runed";
    import ScrapeIntervalSelect from "./scrape-interval-select.svelte";
    import {
        DEFAULT_SCRAPE_INTERVAL,
        scrapeIntervalOf,
        type ScrapeInterval,
    } from "@clowder/uncloud/scrape-interval";
    import StoredMetricsSelect from "./stored-metrics-select.svelte";
    import {
        DEFAULT_STORED_METRICS,
        storedMetricsOf,
        type StoredMetrics,
    } from "@clowder/uncloud/stored-metrics";

    // The submit button lives with the caller and targets this form through `formId`.
    // `ready` turns true once the sidecar listed at least one machine, so the caller knows
    // when a submit button makes sense.
    let {
        formId,
        clusterId,
        mode = "initialize",
        pending = $bindable(false),
        ready = $bindable(false),
        canSubmit = $bindable(false),
        oninitialized,
    }: {
        formId: string;
        clusterId: string;
        mode?: "initialize" | "reinitialize";
        pending?: boolean;
        ready?: boolean;
        canSubmit?: boolean;
        oninitialized: (
            deploymentId: string,
            originatingClusterId: string,
        ) => void;
    } = $props();

    let machine = $state("");

    let retentionDays = $state(14);

    let scrapeInterval = $state<ScrapeInterval>(
        DEFAULT_SCRAPE_INTERVAL,
    );

    let storedMetrics = $state<StoredMetrics>(DEFAULT_STORED_METRICS);

    let hydrated = $state(false);

    const optionsQuery = createQuery(() =>
        orpc.cluster.getInitializationOptions.queryOptions({
            input: { clusterId },
            enabled: clusterId.length > 0,
        }),
    );

    const machines = $derived(optionsQuery.data?.machines ?? []);

    const isReinitialize = $derived(mode === "reinitialize");

    async function handleSubmitted(
        data: { deploymentId: string },
        variables: { clusterId: string },
    ) {
        await Promise.all([
            queryClient.invalidateQueries({
                queryKey: orpc.cluster.getCluster.queryKey({
                    input: { clusterId: variables.clusterId },
                }),
            }),
            queryClient.invalidateQueries({
                queryKey:
                    orpc.cluster.getInitializationOptions.queryKey({
                        input: { clusterId: variables.clusterId },
                    }),
            }),
        ]);

        if (data?.deploymentId)
            oninitialized(data.deploymentId, variables.clusterId);
    }

    const initializeMutationState = createMutation(() =>
        isReinitialize
            ? orpc.cluster.retryInitialization.mutationOptions({
                  onSuccess: handleSubmitted,
              })
            : orpc.cluster.initializeCluster.mutationOptions({
                  onSuccess: handleSubmitted,
              }),
    );

    const errorMessage = $derived(
        initializeMutationState.error
            ? initializeMutationState.error.message ||
                  (isReinitialize
                      ? "Unable to reinitialize the cluster."
                      : "Unable to initialize the cluster.")
            : "",
    );

    // Apply a saved configuration once. Storage is now fixed, so only the machine, retention
    // and scrape interval carry over.
    watch(
        () => optionsQuery.data,
        (data) => {
            if (!data || hydrated) return;
            machine =
                data.configuration?.machine ??
                data.machines[0]?.name ??
                "";
            retentionDays = data.configuration?.retentionDays ?? 14;
            scrapeInterval = scrapeIntervalOf(data.configuration);

            if (data.configuration)
                storedMetrics = storedMetricsOf(data.configuration);
            hydrated = true;
        },
    );

    // The number input crosses the Input component boundary as a string,
    // so coerce before validating. Without this, Number.isInteger("365")
    // is false and every typed value looks invalid.
    const retentionDaysValue = $derived(Number(retentionDays));

    const retentionIsValid = $derived(
        Number.isInteger(retentionDaysValue) &&
            retentionDaysValue >= 1 &&
            retentionDaysValue <= 365,
    );

    $effect(() => {
        pending = initializeMutationState.isPending;
        ready =
            !optionsQuery.isPending &&
            !optionsQuery.isError &&
            machines.length > 0;
        canSubmit =
            Boolean(machine) &&
            retentionIsValid &&
            !initializeMutationState.isPending;
    });

    function submitInitialization(event: SubmitEvent) {
        event.preventDefault();

        if (!canSubmit) return;

        initializeMutationState.mutate({
            clusterId,
            configuration: {
                machine,
                retentionDays: retentionDaysValue,
                scrapeIntervalSeconds: scrapeInterval,
                storedMetrics,
            },
        });
    }
</script>

{#if optionsQuery.isPending}
    <Skeleton loading label="Loading initialization options">
        <div class="space-y-4">
            <div>
                <Label>Machine</Label>
                <p
                    class="mt-2 rounded-lg border border-border p-3 text-sm"
                >
                    Primary cluster machine
                </p>
            </div>
            <div>
                <Label>Retention period</Label>
                <p
                    class="mt-2 rounded-lg border border-border p-3 text-sm"
                >
                    14 days
                </p>
            </div>
        </div>
    </Skeleton>
{:else if optionsQuery.isError}
    <Alert variant="error">
        <Info aria-hidden="true" />
        <AlertTitle>Could not load cluster options</AlertTitle>
        <AlertDescription>
            {optionsQuery.error.message ||
                "The sidecar didn't list the cluster's machines."}
        </AlertDescription>
    </Alert>
{:else if machines.length === 0}
    <Alert variant="warning">
        <Server aria-hidden="true" />
        <AlertTitle>No available machines</AlertTitle>
        <AlertDescription>
            Add an available machine to the cluster before
            initializing monitoring.
        </AlertDescription>
    </Alert>
{:else}
    {#if errorMessage}
        <Alert variant="error" class="mb-4">
            <Info aria-hidden="true" />
            <AlertDescription>
                {errorMessage}
            </AlertDescription>
        </Alert>
    {/if}

    <form
        id={formId}
        method="POST"
        onsubmit={submitInitialization}
        class="space-y-5"
        aria-busy={initializeMutationState.isPending}
    >
        <Field>
            <Label for="initialization-machine" required>
                Deployment machine
            </Label>
            <Select
                bind:value={machine}
                items={machines.map((item) => ({
                    label: item.name,
                    value: item.name,
                }))}
            >
                <SelectTrigger
                    id="initialization-machine"
                    aria-label="Select deployment machine"
                >
                    <SelectValue placeholder="Select a machine" />
                </SelectTrigger>
                <SelectContent>
                    {#each machines as item (item.name)}
                        <SelectItem
                            value={item.name}
                            label={item.name}
                        >
                            <span
                                class="flex min-w-0 items-center gap-2"
                            >
                                <Server
                                    class="size-4 shrink-0 text-muted-foreground"
                                    aria-hidden="true"
                                />
                                <span class="truncate">
                                    {item.name}
                                </span>
                                <span
                                    class="text-xs text-muted-foreground"
                                >
                                    {item.state}
                                </span>
                            </span>
                        </SelectItem>
                    {/each}
                </SelectContent>
            </Select>
            <FieldDescription>
                GreptimeDB runs here. Alloy runs everywhere and
                reports back to it.
            </FieldDescription>
        </Field>

        <Field>
            <Label for="retention-days" required>
                Retention period
            </Label>
            <InputGroup class="max-w-40">
                <InputGroupInput
                    id="retention-days"
                    type="number"
                    min="1"
                    max="365"
                    step="1"
                    bind:value={retentionDays}
                    aria-invalid={retentionIsValid ? undefined : true}
                />
                <InputGroupAddon align="inline-end">
                    days
                </InputGroupAddon>
            </InputGroup>
            <FieldDescription>
                How long metrics and logs are kept, from 1 to 365
                days.
            </FieldDescription>
        </Field>

        <Field>
            <Label for="scrape-interval" required>
                Scrape interval
            </Label>
            <ScrapeIntervalSelect
                id="scrape-interval"
                bind:value={scrapeInterval}
            />
            <FieldDescription>
                How often every machine's metrics are collected.
            </FieldDescription>
        </Field>

        <Field>
            <Label for="stored-metrics" required>
                Stored metrics
            </Label>
            <StoredMetricsSelect
                id="stored-metrics"
                bind:value={storedMetrics}
            />
            <FieldDescription>
                Applies to host and container metrics. Your own
                exporters are always stored whole.
            </FieldDescription>
        </Field>

        <Alert variant="info">
            <ShieldCheck aria-hidden="true" />
            <AlertDescription>
                Deploys as <span class="font-mono">
                    clowder-monitoring
                </span>
                and creates the
                <span class="font-mono">
                    clowder-monitoring-greptime
                </span>
                and
                <span class="font-mono">
                    clowder-monitoring-alloy
                </span>
                volumes automatically.
            </AlertDescription>
        </Alert>
    </form>
{/if}
