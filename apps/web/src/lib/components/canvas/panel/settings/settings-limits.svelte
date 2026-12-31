<!-- CPU and memory limits of each Compose service or manifest container; they edit the draft. -->
<script lang="ts">
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { manifestWorkloads } from "@clowder/kubernetes/documents";
    import {
        serviceLimits,
        setServiceLimits,
    } from "@clowder/uncloud/update-order";
    import type { CanvasService } from "../../graph";
    import {
        containerKey,
        manifestLimits,
        setManifestLimits,
    } from "../manifest-edits";
    import LimitFields from "./limit-fields.svelte";
    import SettingsTitle from "./settings-title.svelte";

    let {
        services,
        isManifests,
        draft,
        readOnly,
        savingDraft,
        saveDraft,
    }: {
        services: CanvasService[];
        isManifests: boolean;
        draft: string;
        readOnly: boolean;
        savingDraft: boolean;
        /** Resolves to the error message, or null once saved. */
        saveDraft: (spec: string) => Promise<string | null>;
    } = $props();

    type Row = {
        key: string;
        name: string;
        /** Null when only the Compose file can change them. */
        limits: { cpus: string; memory: string } | null;
        edit: (cpus: string, memory: string) => string;
    };

    // Left out when the draft can't be read.
    function composeRow(service: string): Row[] {
        try {
            return [
                {
                    key: service,
                    name: service,
                    limits: serviceLimits(draft, service),
                    edit: (cpus, memory) =>
                        setServiceLimits(draft, service, {
                            cpus,
                            memory,
                        }),
                },
            ];
        } catch {
            return [];
        }
    }

    function manifestRows(): Row[] {
        try {
            return manifestLimits(manifestWorkloads(draft)).map(
                (container) => ({
                    key: containerKey(container),
                    name: `${container.workload} · ${container.container}`,
                    limits: container,
                    edit: (cpus, memory) =>
                        setManifestLimits(
                            draft,
                            container,
                            cpus,
                            memory,
                        ),
                }),
            );
        } catch {
            return [];
        }
    }

    const rows = $derived(
        isManifests
            ? manifestRows()
            : services.flatMap((service) => composeRow(service.name)),
    );

    let error = $state("");

    async function save(row: Row, cpus: string, memory: string) {
        try {
            error = (await saveDraft(row.edit(cpus, memory))) ?? "";
        } catch (cause) {
            error =
                cause instanceof Error
                    ? cause.message
                    : "Unable to change the limits.";
        }

        return !error;
    }
</script>

{#each rows as row (row.key)}
    <div>
        <SettingsTitle text={row.name} />
        {#if row.limits}
            <LimitFields
                cpus={row.limits.cpus}
                memory={row.limits.memory}
                kubernetes={isManifests}
                disabled={savingDraft || readOnly}
                save={(cpus, memory) => save(row, cpus, memory)}
            />
        {:else}
            <!-- Written as a variable, or shared through a YAML anchor. -->
            <p class="mt-1 text-sm text-muted-foreground">
                Set in Compose
            </p>
        {/if}
    </div>
{:else}
    <p class="text-sm text-muted-foreground">
        Nothing here takes limits.
    </p>
{/each}
{#if error}
    <Alert variant="error">
        <AlertDescription>{error}</AlertDescription>
    </Alert>
{/if}
