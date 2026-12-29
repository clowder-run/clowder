<!-- Picks the environment labelled pull requests get a copy of, or turns previews off. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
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
    import { Label } from "$lib/components/ui/label";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { createMutation } from "@tanstack/svelte-query";
    import { watch } from "runed";

    let {
        open = $bindable(false),
        projectId,
        environments,
    }: {
        open?: boolean;
        projectId: string;
        environments: {
            id: string;
            name: string;
            isPreview: boolean;
            hasPreviews: boolean;
        }[];
    } = $props();

    const OFF = "off";

    const saved = $derived(
        environments.find((environment) => environment.hasPreviews)
            ?.id ?? OFF,
    );

    let source = $state(OFF);

    const items = $derived([
        { value: OFF, label: "Off" },
        ...environments.flatMap((environment) =>
            environment.isPreview
                ? []
                : [
                      {
                          value: environment.id,
                          label: `Copy ${environment.name}`,
                      },
                  ],
        ),
    ]);

    const save = createMutation(() =>
        orpc.environments.setPreviewEnvironment.mutationOptions({
            onSuccess: async () => {
                await queryClient.invalidateQueries({
                    queryKey: orpc.environments.key(),
                });
                open = false;
            },
        }),
    );

    watch(
        () => open,
        (isOpen, wasOpen) => {
            if (!isOpen || wasOpen === true) return;
            source = saved;
            save.reset();
        },
    );

    function submit(event: SubmitEvent) {
        event.preventDefault();

        if (save.isPending) return;

        save.mutate({
            projectId,
            environmentId: source === OFF ? null : source,
        });
    }
</script>

<Dialog bind:open>
    <DialogContent>
        <DialogHeader>
            <DialogTitle>Pull request previews</DialogTitle>
        </DialogHeader>
        <DialogPanel>
            {#if save.error}
                <Alert variant="error" class="mb-4">
                    <AlertDescription>
                        {save.error.message}
                    </AlertDescription>
                </Alert>
            {/if}
            <form
                id="previews-form"
                method="POST"
                onsubmit={submit}
                aria-busy={save.isPending}
            >
                <Field>
                    <Label for="previews-source">
                        For pull requests labelled "preview"
                    </Label>
                    <Select
                        bind:value={source}
                        {items}
                        disabled={save.isPending}
                    >
                        <SelectTrigger
                            id="previews-source"
                            aria-label="For pull requests labelled preview"
                        >
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {#each items as item (item.value)}
                                <SelectItem
                                    value={item.value}
                                    label={item.label}
                                >
                                    {item.label}
                                </SelectItem>
                            {/each}
                        </SelectContent>
                    </Select>
                </Field>
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                variant="outline"
                disabled={save.isPending}
                onclick={() => (open = false)}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form="previews-form"
                loading={save.isPending}
                disabled={source === saved || save.isPending}
            >
                Save
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
