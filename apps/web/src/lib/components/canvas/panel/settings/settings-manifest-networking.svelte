<!-- Domains of a manifests resource: the hostnames on its HTTPRoutes, edited in the draft. -->
<script lang="ts">
    import { resourceHref } from "$lib/api/hrefs";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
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
    import { hostnameError } from "@clowder/uncloud/ingress";
    import Globe from "phosphor-svelte/lib/GlobeIcon";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import Trash2 from "phosphor-svelte/lib/TrashIcon";
    import type { CanvasResource } from "../../graph";
    import {
        manifestRoutes,
        setRouteHostnames,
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

    const parsed = $derived.by(() => {
        try {
            return { routes: manifestRoutes(draft), invalid: "" };
        } catch (cause) {
            return {
                routes: [],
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
                // A route needs one hostname; with none it answers every host on its Gateway.
                last: route.hostnames.length === 1,
            })),
        ),
    );

    const manifestsHref = $derived(
        `${resourceHref(resource.projectId, resource.id)}&tab=compose`,
    );

    let error = $state("");

    let removing = $state<(typeof domains)[number] | null>(null);

    let adding = $state(false);

    let route = $state("");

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
        chosen !== undefined &&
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
                ? (parsed.routes[0]?.name ?? "")
                : "";
        adding = true;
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
        {#if !readOnly && parsed.routes.length}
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

                    if (
                        ready &&
                        chosen &&
                        (await save(() =>
                            setRouteHostnames(draft, chosen.name, [
                                ...chosen.hostnames,
                                name,
                            ]),
                        ))
                    )
                        adding = false;
                }}
            >
                {#if error}
                    <Alert variant="error">
                        <AlertDescription>{error}</AlertDescription>
                    </Alert>
                {/if}
                {#if parsed.routes.length > 1}
                    <Field>
                        <Label for="manifest-domain-route" required>
                            HTTPRoute
                        </Label>
                        <Select
                            bind:value={route}
                            items={parsed.routes.map((entry) => ({
                                label: entry.name,
                                value: entry.name,
                            }))}
                            disabled={savingDraft}
                            required
                        >
                            <SelectTrigger
                                id="manifest-domain-route"
                                aria-label="HTTPRoute"
                            >
                                <SelectValue
                                    placeholder="Select a route"
                                />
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
                    {:else}
                        <p class="text-xs text-muted-foreground">
                            Point its DNS at your Gateway's load
                            balancer.
                        </p>
                    {/if}
                </Field>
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
