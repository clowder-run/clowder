<!-- Domains of a manifests resource: the hostnames on its HTTPRoutes and Ingresses, edited in the draft. -->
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
    import { environmentNamespace } from "@clowder/kubernetes/manifests";
    import { hostnameError } from "@clowder/uncloud/ingress";
    import { createQuery } from "@tanstack/svelte-query";
    import Globe from "$lib/lunicons/GlobeIcon.svelte";
    import Plus from "$lib/lunicons/PlusIcon.svelte";
    import Trash2 from "$lib/lunicons/TrashIcon.svelte";
    import { getCanvasCluster } from "../../context";
    import type { CanvasResource } from "../../graph";
    import RouteTargetSelect from "../../route-target-select.svelte";
    import {
        addIngress,
        addRoute,
        manifestRoutes,
        preferredServicePort,
        setRouteHostnames,
        workloadServicePorts,
        type RouteKind,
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
                    environmentNamespace(
                        resource.environmentId,
                        resource.namespace,
                    ),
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
                kind: route.kind,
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
                environmentId: resource.environmentId,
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
            // Until each Gateway has reported on the routes' current generation and each
            // Ingress controller has published an address.
            refetchInterval: (query) =>
                query.state.data?.routes.some(
                    (route) => route.waiting.length > 0,
                ) ||
                query.state.data?.ingresses.some(
                    (ingress) => ingress.address === null,
                )
                    ? 5000
                    : false,
            // It reads what this resource deployed, by Clowder's label in the project's namespace,
            // which never finds an imported workload's routes.
            enabled: !resource.imported,
        }),
    );

    // A finished deploy changes the routes, so ask their Gateways and controllers again.
    // "unseen" until the first run, so opening the panel doesn't fetch twice.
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

    // Where the domain points: its Gateway's address, or its deployed Ingress's, which is null
    // until the controller publishes one.
    function routeAddress(
        kind: RouteKind,
        route: string,
        gateway?: string,
    ) {
        if (kind === "HTTPRoute") return gatewayAddress(gateway);

        return statusQuery.data?.ingresses.find(
            (entry) => entry.name === route,
        )?.address;
    }

    // What the deployed HTTPRoutes' Gateways report, by route name. Only HTTPRoute rows read it:
    // an Ingress may share a name with an HTTPRoute.
    const routeWarnings = $derived(
        new Map(
            (statusQuery.data?.routes ?? []).map((route) => [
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

    // Can't be a route's key, `kind/name`.
    const NEW_ROUTE = "+new";

    const routeKey = (entry: { kind: RouteKind; name: string }) =>
        `${entry.kind}/${entry.name}`;

    // An existing route's key, or NEW_ROUTE.
    let route = $state(NEW_ROUTE);

    let workload = $state("");

    // A new route's kind, and its Gateway or IngressClass.
    let newKind = $state<RouteKind | null>(null);

    let target = $state("");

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

    // Gateway API and Ingress hostnames take no trailing dot.
    const name = $derived(
        hostname.trim().toLowerCase().replace(/\.$/u, ""),
    );

    const nameError = $derived(name ? hostnameError(name) : null);

    const chosen = $derived(
        parsed.routes.find((entry) => routeKey(entry) === route),
    );

    const chosenAddress = $derived(
        chosen &&
            routeAddress(
                chosen.kind,
                chosen.name,
                chosen.gateways[0],
            ),
    );

    const duplicate = $derived(
        chosen?.hostnames.includes(name) === true,
    );

    const ready = $derived(
        (chosen !== undefined ||
            (route === NEW_ROUTE &&
                Boolean(workload) &&
                chosenPort !== undefined &&
                newKind !== null &&
                Boolean(target))) &&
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
            parsed.routes.length === 1 && parsed.routes[0]
                ? routeKey(parsed.routes[0])
                : NEW_ROUTE;
        workload =
            parsed.workloads.length === 1
                ? (parsed.workloads[0] ?? "")
                : "";
        adding = true;
    }

    function addDomain() {
        if (chosen)
            return setRouteHostnames(
                draft,
                chosen.kind,
                chosen.name,
                [...chosen.hostnames, name],
            );

        const [kind = "", workloadName = ""] = workload.split("/");

        return (newKind === "Ingress" ? addIngress : addRoute)(
            draft,
            kind,
            workloadName,
            name,
            target,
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
            {#each domains as domain (`${domain.kind}/${domain.route}/${domain.hostname}`)}
                {@const address = routeAddress(
                    domain.kind,
                    domain.route,
                    domain.gateway,
                )}
                {@const warnings =
                    domain.kind === "HTTPRoute"
                        ? (routeWarnings.get(domain.route) ?? [])
                        : []}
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
                            {domain.kind}
                            {domain.route}
                        </p>
                        {#if address}
                            <DnsRecord
                                class="mt-0.5"
                                record={dnsRecord(
                                    domain.hostname,
                                    address,
                                )}
                                title={domain.kind === "HTTPRoute"
                                    ? "Point the domain at its Gateway with this record."
                                    : "Point the domain at its Ingress controller with this record."}
                            />
                        {:else if domain.kind === "Ingress" && statusQuery.data}
                            <p
                                class="mt-0.5 text-xs text-muted-foreground"
                            >
                                {address === null
                                    ? "Waiting for the Ingress controller to publish an address."
                                    : "Its DNS record shows here once the Ingress is deployed."}
                            </p>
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
                        The routes answer every hostname. Add a domain
                        to narrow them.
                    {:else if parsed.workloads.length}
                        No domain yet. Add one to route it to a
                        workload's Service.
                    {:else}
                        No HTTPRoute or Ingress yet. <a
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
        description="It is removed from {domain.kind} {domain.route} in the draft and stops being routed on the next deploy."
        confirmLabel="Remove"
        pending={savingDraft}
        {error}
        onconfirm={async () => {
            const route = parsed.routes.find(
                (entry) =>
                    entry.kind === domain.kind &&
                    entry.name === domain.route,
            );

            if (
                route &&
                (await save(() =>
                    setRouteHostnames(
                        draft,
                        route.kind,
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
                            Route
                        </Label>
                        <Select
                            bind:value={route}
                            items={[
                                ...parsed.routes.map((entry) => ({
                                    label: `${entry.kind} ${entry.name}`,
                                    value: routeKey(entry),
                                })),
                                {
                                    label: "New route",
                                    value: NEW_ROUTE,
                                },
                            ]}
                            disabled={savingDraft}
                        >
                            <SelectTrigger
                                id="manifest-domain-route"
                                aria-label="Route"
                            >
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {#each parsed.routes as entry (routeKey(entry))}
                                    <SelectItem
                                        value={routeKey(entry)}
                                        label="{entry.kind} {entry.name}"
                                    >
                                        {entry.kind}
                                        {entry.name}
                                    </SelectItem>
                                {/each}
                                <SelectItem
                                    value={NEW_ROUTE}
                                    label="New route"
                                >
                                    New route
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
                    {:else if chosen && chosenAddress && name}
                        <DnsRecord
                            record={dnsRecord(name, chosenAddress)}
                            title={chosen.kind === "HTTPRoute"
                                ? "Point the domain at the route's Gateway with this record."
                                : "Point the domain at the Ingress controller with this record."}
                        />
                    {:else if chosen}
                        <p class="text-xs text-muted-foreground">
                            {chosen.kind === "HTTPRoute"
                                ? "Point its DNS at your Gateway's load balancer."
                                : "Networking shows its DNS record once the Ingress has an address."}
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
                    <RouteTargetSelect
                        id="manifest-domain-target"
                        projectId={resource.projectId}
                        hostname={name}
                        bind:kind={newKind}
                        bind:value={target}
                    />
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
