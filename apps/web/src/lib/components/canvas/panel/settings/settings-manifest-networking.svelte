<!-- Domains of a manifests resource: the hostnames on its HTTPRoutes, edited in the draft. -->
<script lang="ts">
    import { resourceHref } from "$lib/api/hrefs";
    import { orpc } from "$lib/api/orpc";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import DnsRecord from "$lib/components/shared/dns-record.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Field } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { dnsRecord } from "$lib/dns";
    import { manifestWorkloads } from "@clowder/kubernetes/documents";
    import { projectNamespace } from "@clowder/kubernetes/manifests";
    import { hostnameError } from "@clowder/uncloud/ingress";
    import { createQuery } from "@tanstack/svelte-query";
    import Globe from "phosphor-svelte/lib/GlobeIcon";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import Trash2 from "phosphor-svelte/lib/TrashIcon";
    import { getCanvasCluster } from "../../context";
    import GatewaySelect from "../../gateway-select.svelte";
    import type { CanvasResource } from "../../graph";
    import {
        addRoute,
        manifestRoutes,
        preferredServicePort,
        setRouteHostnames,
        workloadServicePorts,
        type ServicePort,
    } from "../manifest-edits";
    import SettingsTitle from "./settings-title.svelte";

    let {
        resource,
        draft,
        readOnly,
        savingDraft,
        saveDraft,
    }: {
        resource: CanvasResource;
        draft: string;
        readOnly: boolean;
        savingDraft: boolean;
        /** Resolves to the error message, or null once saved. */
        saveDraft: (spec: string) => Promise<string | null>;
    } = $props();

    const cluster = getCanvasCluster();

    const parsed = $derived.by(() => {
        try {
            return {
                routes: manifestRoutes(
                    draft,
                    projectNamespace(resource.projectId),
                ),
                workloads: manifestWorkloads(draft).map(
                    (entry) => `${entry.kind}/${entry.name}`,
                ),
                invalid: "",
            };
        } catch (cause) {
            return {
                routes: [],
                workloads: [],
                invalid:
                    cause instanceof Error
                        ? cause.message
                        : "The manifests can't be read.",
            };
        }
    });

    const domains = $derived(
        parsed.routes.flatMap((route) =>
            route.hostnames.map((hostname) => ({
                route: route.name,
                hostname,
                gateway: route.gateways[0],
                // A route needs one hostname; with none it answers every host on its Gateway.
                last: route.hostnames.length === 1,
            })),
        ),
    );

    const manifestsHref = $derived(
        `${resourceHref(resource.projectId, resource.id)}&tab=compose`,
    );

    // Without the Gateway API and permission to list Gateways, rows go without a DNS record.
    const gatewaysQuery = createQuery(() =>
        orpc.cluster.listGateways.queryOptions({
            input: {
                clusterId: cluster.id,
                projectId: resource.projectId,
            },
            enabled: cluster.capabilities?.gateways === true,
        }),
    );

    const statusQuery = createQuery(() =>
        orpc.cluster.getRouteStatus.queryOptions({
            input: {
                clusterId: cluster.id,
                projectId: resource.projectId,
                resourceId: resource.id,
            },
            // Until each Gateway has reported on the routes' current generation.
            refetchInterval: (query) =>
                query.state.data?.some(
                    (route) => route.waiting.length > 0,
                )
                    ? 5000
                    : false,
        }),
    );

    // A finished deploy changes the routes, so ask their Gateways again. "unseen" until the
    // first run, so opening the panel doesn't fetch twice.
    let finishedAt: number | null | "unseen" = "unseen";

    $effect(() => {
        const time = resource.deploymentFinishedAt?.getTime() ?? null;

        if (finishedAt !== "unseen" && time !== finishedAt)
            void statusQuery.refetch();

        finishedAt = time;
    });

    function gatewayAddress(gateway: string | undefined) {
        return gatewaysQuery.data?.gateways.find(
            (entry) => entry.id === gateway,
        )?.addresses[0]?.value;
    }

    // What the deployed routes' Gateways report, by route name.
    const routeWarnings = $derived(
        new Map(
            (statusQuery.data ?? []).map((route) => [
                route.name,
                [
                    ...route.problems,
                    ...route.waiting.map(
                        (gateway) =>
                            `has no report from Gateway ${gateway} yet`,
                    ),
                ],
            ]),
        ),
    );

    let error = $state("");

    let removing = $state<(typeof domains)[number] | null>(null);

    let adding = $state(false);

    // Can't be a route's name, which is a DNS label.
    const NEW_ROUTE = "+new";

    // An existing route's name, or NEW_ROUTE.
    let route = $state(NEW_ROUTE);

    let workload = $state("");

    let gateway = $state("");

    // The new route's backend, as `service:port`.
    let backend = $state("");

    const backendKey = (entry: ServicePort) =>
        `${entry.service}:${entry.port}`;

    // The ports of the Services selecting the new route's workload.
    const ports = $derived.by(() => {
        const [kind = "", workloadName = ""] = workload.split("/");

        return route === NEW_ROUTE && workloadName && !parsed.invalid
            ? workloadServicePorts(draft, kind, workloadName)
            : [];
    });

    const chosenPort = $derived(
        ports.find((entry) => backendKey(entry) === backend),
    );

    // A workload's ports change with it, so the preferred one is picked again.
    $effect(() => {
        if (chosenPort) return;

        const preferred = preferredServicePort(ports);

        backend = preferred ? backendKey(preferred) : "";
    });

    let hostname = $state("");

    // Gateway API hostnames take no trailing dot.
    const name = $derived(
        hostname.trim().toLowerCase().replace(/\.$/u, ""),
    );

    const nameError = $derived(name ? hostnameError(name) : null);

    const chosen = $derived(
        parsed.routes.find((entry) => entry.name === route),
    );

    const duplicate = $derived(
        chosen?.hostnames.includes(name) === true,
    );

    const ready = $derived(
        (chosen !== undefined ||
            (route === NEW_ROUTE &&
                Boolean(workload) &&
                chosenPort !== undefined &&
                Boolean(gateway))) &&
            Boolean(name) &&
            !nameError &&
            !duplicate &&
            !savingDraft,
    );

    async function save(edit: () => string) {
        error = "";

        try {
            error = (await saveDraft(edit())) ?? "";
        } catch (cause) {
            error =
                cause instanceof Error
                    ? cause.message
                    : "Unable to update the manifests.";
        }

        return !error;
    }

    function startAdding() {
        error = "";
        hostname = "";
        route =
            parsed.routes.length === 1
                ? (parsed.routes[0]?.name ?? NEW_ROUTE)
                : NEW_ROUTE;
        workload =
            parsed.workloads.length === 1
                ? (parsed.workloads[0] ?? "")
                : "";
        adding = true;
    }

    function addDomain() {
        if (chosen)
            return setRouteHostnames(draft, chosen.name, [
                ...chosen.hostnames,
                name,
            ]);

        const [kind = "", workloadName = ""] = workload.split("/");

        return addRoute(
            draft,
            kind,
            workloadName,
            name,
            gateway,
            chosenPort?.service ?? "",
            chosenPort?.port ?? 0,
        );
    }
</script>

<div>
    <SettingsTitle text="Public Networking" />
    {#if parsed.invalid}
        <Alert variant="error" class="mt-3">
            <AlertDescription>
                {parsed.invalid} Fix the manifests to edit their domains.
            </AlertDescription>
        </Alert>
    {:else}
        <div class="mt-3 space-y-2">
            {#each domains as domain (`${domain.route}/${domain.hostname}`)}
                {@const address = gatewayAddress(domain.gateway)}
                {@const warnings =
                    routeWarnings.get(domain.route) ?? []}
                <div
                    class="flex items-center gap-4 rounded-md border px-4 py-3"
                >
                    <Globe
                        class="size-5 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                    />
                    <div class="min-w-0 flex-1">
                        {#if domain.hostname.startsWith("*")}
                            <p class="truncate">{domain.hostname}</p>
                        {:else}
                            <a
                                href="https://{domain.hostname}"
                                target="_blank"
                                rel="noreferrer"
                                class="block truncate hover:underline"
                            >
                                {domain.hostname}
                            </a>
                        {/if}
                        <p
                            class="mt-0.5 truncate text-xs text-muted-foreground"
                        >
                            HTTPRoute {domain.route}
                        </p>
                        {#if address}
                            <DnsRecord
                                class="mt-0.5"
                                record={dnsRecord(
                                    domain.hostname,
                                    address,
                                )}
                                title="Point the domain at its Gateway with this record."
                            />
                        {/if}
                        {#each warnings as warning, index (index)}
                            <p
                                class="mt-0.5 text-xs text-warning-foreground"
                            >
                                HTTPRoute {domain.route}
                                {warning}
                            </p>
                        {/each}
                    </div>
                    {#if !readOnly}
                        <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label="Remove {domain.hostname}"
                            title={domain.last
                                ? "A route keeps at least one domain. Remove the route in the manifests."
                                : undefined}
                            disabled={domain.last || savingDraft}
                            onclick={() => {
                                error = "";
                                removing = domain;
                            }}
                        >
                            <Trash2
                                class="size-4"
                                aria-hidden="true"
                            />
                        </Button>
                    {/if}
                </div>
            {:else}
                <p
                    class="rounded-md border border-dashed px-4 py-3 text-sm text-muted-foreground"
                >
                    {#if parsed.routes.length}
                        The HTTPRoutes answer every hostname on their
                        Gateway. Add a domain to narrow them.
                    {:else if parsed.workloads.length}
                        No HTTPRoute yet. Add a domain to route one to
                        a workload's Service.
                    {:else}
                        No HTTPRoute yet. <a
                            href={manifestsHref}
                            class="underline hover:text-foreground"
                        >
                            Add one in the manifests
                        </a>
                        to publish a domain.
                    {/if}
                </p>
            {/each}
        </div>
        {#if error && !removing && !adding}
            <Alert variant="error" class="mt-3">
                <AlertDescription>{error}</AlertDescription>
            </Alert>
        {/if}
        {#if !readOnly && (parsed.routes.length || parsed.workloads.length)}
            <div class="mt-3">
                <Button
                    variant="outline"
                    disabled={savingDraft}
                    onclick={startAdding}
                >
                    <Plus class="size-4" aria-hidden="true" />
                    Custom Domain
                </Button>
            </div>
        {/if}
    {/if}
</div>

{#if removing}
    {@const domain = removing}
    <ConfirmDialog
        bind:open={
            () => removing !== null,
            (open) => {
                if (!open) removing = null;
            }
        }
        title="Remove {domain.hostname}?"
        description="It is removed from HTTPRoute {domain.route} in the draft and stops being routed on the next deploy."
        confirmLabel="Remove"
        pending={savingDraft}
        {error}
        onconfirm={async () => {
            const route = parsed.routes.find(
                (entry) => entry.name === domain.route,
            );

            if (
                route &&
                (await save(() =>
                    setRouteHostnames(
                        draft,
                        route.name,
                        route.hostnames.filter(
                            (entry) => entry !== domain.hostname,
                        ),
                    ),
                ))
            )
                removing = null;
        }}
    />
{/if}

<Dialog
    bind:open={
        () => adding,
        (open) => {
            if (!open && !savingDraft) adding = false;
        }
    }
>
    <DialogContent class="sm:max-w-md">
        <DialogHeader>
            <DialogTitle>Custom Domain</DialogTitle>
        </DialogHeader>
        <DialogPanel>
            <form
                id="manifest-domain-form"
                class="space-y-4"
                onsubmit={async (event) => {
                    event.preventDefault();

                    if (ready && (await save(addDomain)))
                        adding = false;
                }}
            >
                {#if error}
                    <Alert variant="error">
                        <AlertDescription>{error}</AlertDescription>
                    </Alert>
                {/if}
                {#if parsed.routes.length}
                    <Field>
                        <Label for="manifest-domain-route" required>
                            HTTPRoute
                        </Label>
                        <Select
                            bind:value={route}
                            items={[
                                ...parsed.routes.map((entry) => ({
                                    label: entry.name,
                                    value: entry.name,
                                })),
                                {
                                    label: "New HTTPRoute",
                                    value: NEW_ROUTE,
                                },
                            ]}
                            disabled={savingDraft}
                        >
                            <SelectTrigger
                                id="manifest-domain-route"
                                aria-label="HTTPRoute"
                            >
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {#each parsed.routes as entry (entry.name)}
                                    <SelectItem
                                        value={entry.name}
                                        label={entry.name}
                                    >
                                        {entry.name}
                                    </SelectItem>
                                {/each}
                                <SelectItem
                                    value={NEW_ROUTE}
                                    label="New HTTPRoute"
                                >
                                    New HTTPRoute
                                </SelectItem>
                            </SelectContent>
                        </Select>
                    </Field>
                {/if}
                <Field>
                    <Label for="manifest-domain-hostname" required>
                        Domain
                    </Label>
                    <Input
                        id="manifest-domain-hostname"
                        bind:value={hostname}
                        placeholder="app.example.com"
                        autocomplete="off"
                        spellcheck={false}
                        aria-invalid={Boolean(nameError) || duplicate}
                        disabled={savingDraft}
                    />
                    {#if nameError}
                        <p
                            class="text-xs text-destructive-foreground"
                        >
                            {nameError}
                        </p>
                    {:else if duplicate}
                        <p
                            class="text-xs text-destructive-foreground"
                        >
                            {chosen?.name} already answers {name}.
                        </p>
                    {:else if chosen && gatewayAddress(chosen.gateways[0]) && name}
                        <DnsRecord
                            record={dnsRecord(
                                name,
                                gatewayAddress(chosen.gateways[0]) ??
                                    "",
                            )}
                            title="Point the domain at the route's Gateway with this record."
                        />
                    {:else if chosen}
                        <p class="text-xs text-muted-foreground">
                            Point its DNS at your Gateway's load
                            balancer.
                        </p>
                    {/if}
                </Field>
                {#if !chosen}
                    {#if parsed.workloads.length > 1}
                        <Field>
                            <Label
                                for="manifest-domain-workload"
                                required
                            >
                                Workload
                            </Label>
                            <Select
                                bind:value={workload}
                                items={parsed.workloads.map(
                                    (entry) => ({
                                        label: entry,
                                        value: entry,
                                    }),
                                )}
                                disabled={savingDraft}
                            >
                                <SelectTrigger
                                    id="manifest-domain-workload"
                                    aria-label="Workload"
                                >
                                    <SelectValue
                                        placeholder="Select a workload"
                                    />
                                </SelectTrigger>
                                <SelectContent>
                                    {#each parsed.workloads as entry (entry)}
                                        <SelectItem
                                            value={entry}
                                            label={entry}
                                        >
                                            {entry}
                                        </SelectItem>
                                    {/each}
                                </SelectContent>
                            </Select>
                        </Field>
                    {/if}
                    {#if workload && ports.length === 0}
                        <p class="text-xs text-muted-foreground">
                            No Service with a port selects this
                            workload's pods. Add one in the <a
                                href={manifestsHref}
                                class="underline hover:text-foreground"
                            >
                                Manifests tab
                            </a>
                            first.
                        </p>
                    {:else if ports.length > 1}
                        <Field>
                            <Label
                                for="manifest-domain-port"
                                required
                            >
                                Service port
                            </Label>
                            <Select
                                bind:value={backend}
                                items={ports.map((entry) => ({
                                    label: `${entry.service} :${entry.port}`,
                                    value: backendKey(entry),
                                }))}
                                disabled={savingDraft}
                            >
                                <SelectTrigger
                                    id="manifest-domain-port"
                                    aria-label="Service port"
                                >
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {#each ports as entry (backendKey(entry))}
                                        <SelectItem
                                            value={backendKey(entry)}
                                            label="{entry.service} :{entry.port}"
                                        >
                                            {entry.service} :{entry.port}
                                            {#if entry.name}
                                                <span
                                                    class="text-xs text-muted-foreground"
                                                >
                                                    {entry.name}
                                                </span>
                                            {/if}
                                        </SelectItem>
                                    {/each}
                                </SelectContent>
                            </Select>
                        </Field>
                    {/if}
                    <Field>
                        <Label for="manifest-domain-gateway" required>
                            Gateway
                        </Label>
                        <GatewaySelect
                            id="manifest-domain-gateway"
                            clusterId={cluster.id}
                            projectId={resource.projectId}
                            hostname={name}
                            bind:value={gateway}
                        />
                    </Field>
                {/if}
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                variant="outline"
                onclick={() => (adding = false)}
                disabled={savingDraft}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form="manifest-domain-form"
                loading={savingDraft}
                disabled={!ready}
            >
                Add Domain
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
