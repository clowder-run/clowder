<!-- Adds an S3 connection, starting with its provider, or changes a saved one. -->
<script lang="ts">
    import { goto } from "$app/navigation";
    import ConnectionFields from "$lib/components/s3/connection-fields.svelte";
    import ProviderIcon from "$lib/components/s3/provider-icon.svelte";
    import S3ProviderPicker from "$lib/components/s3/s3-provider-picker.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogDescription,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Field } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import { orpc, queryClient } from "$lib/api/orpc";
    import {
        s3ConnectionInput,
        s3Draft,
        s3DraftComplete,
        type S3ConnectionDraft,
    } from "$lib/s3";
    import {
        S3_PROVIDER_IDS,
        s3Providers,
        type S3ProviderId,
    } from "@clowder/s3/providers";
    import { createMutation } from "@tanstack/svelte-query";
    import { parseAsStringLiteral, useQueryState } from "nuqs-svelte";
    import ArrowLeft from "$lib/lunicons/ArrowLeftIcon.svelte";
    import { watch } from "runed";
    import { onDestroy, tick } from "svelte";
    import type { S3Connection } from "./s3";
    import { testS3Connection } from "./s3-test";

    let {
        open = $bindable(false),
        connection = null,
    }: {
        open?: boolean;
        /** The one to change; without it, a new one is added. */
        connection?: Omit<S3Connection, "buckets"> | null;
    } = $props();

    // In the URL, so an empty page can open the form for a provider picked there.
    const picked = useQueryState(
        "provider",
        parseAsStringLiteral(S3_PROVIDER_IDS).withOptions({
            shallow: true,
            scroll: false,
        }),
    );

    // What it opened with, kept while it closes.
    let saved = $state.raw<typeof connection>(null);

    // Changes whenever the form opens or closes, so a save that ends later leaves what's there alone.
    let opening = {};

    onDestroy(() => {
        opening = {};
    });

    let provider = $state<S3ProviderId | null>(null);

    let name = $state("");

    // Secrets live here, never in the URL.
    let draft = $state<S3ConnectionDraft>(s3Draft());

    watch(
        () => open,
        (isOpen, wasOpen) => {
            opening = {};

            // The next one starts with picking a provider again.
            if (!isOpen && wasOpen) void picked.set(null);

            if (!isOpen || wasOpen) return;

            saved = connection;
            provider = connection?.provider ?? picked.current;
            name = connection?.name ?? nameFor(provider);
            draft = s3Draft(connection);
            createState.reset();
            updateState.reset();
            testState.reset();
        },
    );

    /** Most connections are called what they connect to. */
    function nameFor(id: S3ProviderId | null) {
        return id && id !== "generic" ? s3Providers[id].name : "";
    }

    function pick(id: S3ProviderId | null) {
        provider = id;
        name = nameFor(id);
        draft = s3Draft();
        createState.reset();
        testState.reset();
        void picked.set(id);

        // The tile that had the focus is gone.
        void tick().then(() =>
            document.getElementById("s3-name")?.focus(),
        );
    }

    const createState = createMutation(() =>
        orpc.s3.create.mutationOptions(),
    );

    const updateState = createMutation(() =>
        orpc.s3.update.mutationOptions(),
    );

    const saveState = $derived(saved ? updateState : createState);

    const testState = createMutation(testS3Connection);

    const pending = $derived(
        saveState.isPending || testState.isPending,
    );

    const complete = $derived(
        provider !== null && s3DraftComplete(provider, draft, !saved),
    );

    const input = $derived(
        provider && s3ConnectionInput(provider, draft),
    );

    const failure = $derived(saveState.error ?? testState.error);

    async function save(event: SubmitEvent) {
        event.preventDefault();

        if (!input || !complete || !name.trim() || pending) return;

        testState.reset();

        const fields = { name: name.trim(), connection: input };
        const own = opening;

        try {
            const { id } = saved
                ? await updateState.mutateAsync({
                      ...fields,
                      connectionId: saved.id,
                      version: saved.version,
                  })
                : await createState.mutateAsync(fields);

            if (own === opening) {
                if (saved) open = false;
                // Replaced, so Back doesn't return to the finished form.
                else await goto(`/s3/${id}`, { replaceState: true });
            }
        } catch {
            // The form shows it.
            return;
        }

        await queryClient.invalidateQueries({
            queryKey: orpc.s3.key(),
        });
    }

    function test() {
        if (!input || !complete || pending) return;

        saveState.reset();
        testState.mutate({
            connection: input,
            ...(saved && {
                connectionId: saved.id,
                version: saved.version,
            }),
        });
    }
</script>

<!-- Stays while it saves, so an error has somewhere to show. -->
<Dialog
    bind:open={
        () => open,
        (next) => {
            if (next || !saveState.isPending) open = next;
        }
    }
>
    <DialogContent class={provider ? "" : "max-w-xl"}>
        {#if !provider}
            <DialogHeader>
                <DialogTitle>Add S3 connection</DialogTitle>
            </DialogHeader>
            <DialogPanel>
                <S3ProviderPicker onpick={pick} />
            </DialogPanel>
        {:else}
            <DialogHeader>
                <DialogTitle class="flex items-center gap-2.5">
                    {#if !saved}
                        <Button
                            size="icon-sm"
                            variant="ghost"
                            class="-ms-1.5"
                            aria-label="Pick another provider"
                            disabled={pending}
                            onclick={() => pick(null)}
                        >
                            <ArrowLeft aria-hidden="true" />
                        </Button>
                    {/if}
                    <ProviderIcon {provider} class="size-5.5" />
                    <span class="min-w-0 truncate">
                        {saved
                            ? `Edit ${saved.name}`
                            : s3Providers[provider].name}
                    </span>
                </DialogTitle>
                <DialogDescription>
                    {saved
                        ? "Changing the endpoint or account requires the credentials again."
                        : s3Providers[provider].description}
                </DialogDescription>
            </DialogHeader>
            <DialogPanel>
                {#if failure}
                    <Alert variant="error" class="mb-4" role="alert">
                        <AlertDescription>
                            {failure.message}
                        </AlertDescription>
                    </Alert>
                {:else if testState.data}
                    <Alert
                        variant={testState.data.success
                            ? "success"
                            : "error"}
                        class="mb-4"
                        role="status"
                    >
                        <AlertDescription>
                            {testState.data.message}
                        </AlertDescription>
                    </Alert>
                {/if}
                <form
                    id="s3-connection-form"
                    method="POST"
                    onsubmit={save}
                    class="space-y-4"
                    aria-busy={pending}
                >
                    <Field>
                        <Label for="s3-name" required>Name</Label>
                        <Input
                            id="s3-name"
                            bind:value={name}
                            placeholder="Production storage"
                            autocomplete="off"
                            maxlength={100}
                            disabled={pending}
                        />
                    </Field>
                    <ConnectionFields
                        {provider}
                        editing={saved !== null}
                        disabled={pending}
                        bind:endpoint={draft.endpoint}
                        bind:region={draft.region}
                        bind:forcePathStyle={draft.forcePathStyle}
                        bind:bucket={draft.bucket}
                        bind:accountId={draft.accountId}
                        bind:accessKey={draft.accessKey}
                        bind:secretKey={draft.secretKey}
                        bind:apiToken={draft.apiToken}
                    />
                </form>
            </DialogPanel>
            <DialogFooter>
                <Button
                    variant="outline"
                    onclick={test}
                    loading={testState.isPending}
                    disabled={!complete || pending}
                >
                    Test connection
                </Button>
                <Button
                    type="submit"
                    form="s3-connection-form"
                    loading={saveState.isPending}
                    disabled={!complete || !name.trim() || pending}
                >
                    {saved ? "Save" : "Add connection"}
                </Button>
            </DialogFooter>
        {/if}
    </DialogContent>
</Dialog>
