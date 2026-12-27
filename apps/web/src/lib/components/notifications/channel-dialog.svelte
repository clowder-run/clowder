<!-- Adds a notification channel, starting with its service, or changes one. -->
<script lang="ts">
    import type {
        NotificationChannelConfig,
        NotificationChannelType,
        NotificationEvent,
    } from "@clowder/db/schema/index";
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
    import {
        Field,
        FieldDescription,
    } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import { createMutation } from "@tanstack/svelte-query";
    import { parseAsStringLiteral, useQueryState } from "nuqs-svelte";
    import ArrowLeft from "$lib/lunicons/ArrowLeftIcon.svelte";
    import { watch } from "runed";
    import { onDestroy, tick } from "svelte";
    import { testChannel } from "./channel-test";
    import {
        allEvents,
        channelTypeIds,
        channelTypes,
        type Channel,
    } from "./channels";
    import EventPicker from "./event-picker.svelte";
    import ServiceIcon from "./service-icon.svelte";
    import ServicePicker from "./service-picker.svelte";

    let {
        open = $bindable(false),
        channel = null,
    }: {
        open?: boolean;
        /** The one to change; without it, a new one is added. */
        channel?: Channel | null;
    } = $props();

    // In the URL, so an empty page can open the form for a service picked there.
    const picked = useQueryState(
        "service",
        parseAsStringLiteral(channelTypeIds).withOptions({
            shallow: true,
            scroll: false,
        }),
    );

    // What it opened with, kept while it closes.
    let saved = $state.raw<Channel | null>(null);

    // Changes whenever the form opens or closes, so a save that ends later leaves what's there alone.
    let opening = {};

    onDestroy(() => {
        opening = {};
    });

    let type = $state<NotificationChannelType | null>(null);

    const fields = $derived(type ? channelTypes[type].fields : []);

    let name = $state("");

    let values = $state<Record<string, string>>({});

    let events = $state<NotificationEvent[]>([]);

    const createState = createMutation(() =>
        orpc.notifications.create.mutationOptions(),
    );

    const updateState = createMutation(() =>
        orpc.notifications.update.mutationOptions(),
    );

    const testState = createMutation(testChannel);

    const saveState = $derived(saved ? updateState : createState);

    // Every field starts as a string: the input treats an undefined value as uncontrolled and
    // never writes back to the binding.
    function emptyValues(next: NotificationChannelType | null) {
        const empty = Object.fromEntries(
            (next ? channelTypes[next].fields : []).map((field) => [
                field.key,
                "",
            ]),
        );

        return next === "ntfy" && !saved
            ? { ...empty, serverUrl: "https://ntfy.sh" }
            : empty;
    }

    watch(
        () => open,
        (isOpen, wasOpen) => {
            opening = {};

            // The next one starts with picking a service again.
            if (!isOpen && wasOpen) void picked.set(null);

            if (!isOpen || wasOpen) return;

            saved = channel;
            type = channel?.type ?? picked.current;
            name = channel?.name ?? "";
            values = emptyValues(type);
            // Some channels have an event stored twice, which the API refuses.
            events = [...new Set(channel?.events ?? allEvents)];
            createState.reset();
            updateState.reset();
        },
    );

    function pick(next: NotificationChannelType | null) {
        type = next;
        values = emptyValues(next);
        createState.reset();
        void picked.set(next);

        // The tile that had the focus is gone.
        void tick().then(() =>
            document.getElementById("notification-name")?.focus(),
        );
    }

    const entered = $derived(
        Object.fromEntries(
            fields.flatMap(({ key }) => {
                const value = values[key]?.trim();

                return value ? [[key, value]] : [];
            }),
        ),
    );

    const moved = $derived(Object.keys(entered).length > 0);

    // A new server never gets the token or secret of the old one, so those start over with it.
    const newAddress = $derived(
        Boolean(entered.serverUrl ?? entered.url),
    );

    function placeholder({
        placeholder,
        optional,
    }: (typeof fields)[number]) {
        if (!saved) return placeholder;

        return newAddress && optional
            ? "Enter it again, or leave blank for none"
            : "Leave blank to keep the saved value";
    }

    const valid = $derived(
        name.trim() !== "" &&
            events.length > 0 &&
            // A saved channel keeps what's left empty.
            (saved !== null ||
                fields.every(
                    ({ key, optional }) => optional || entered[key],
                )),
    );

    async function save(submit: SubmitEvent) {
        submit.preventDefault();

        if (!type || !valid || saveState.isPending) return;

        const own = opening;
        const destination = moved ? entered : undefined;

        try {
            const { id: channelId } = saved
                ? await updateState.mutateAsync({
                      channelId: saved.id,
                      name: name.trim(),
                      events,
                      destination,
                  })
                : await createState.mutateAsync({
                      name: name.trim(),
                      events,
                      // SAFETY: the fields come from this type's entry; the server validates the shape.
                      config: {
                          type,
                          ...entered,
                      } as NotificationChannelConfig,
                  });

            if (own === opening) open = false;

            await queryClient.invalidateQueries({
                queryKey: orpc.notifications.list.key(),
            });

            // Shows right away whether a new destination works.
            if (destination) testState.mutate({ channelId });
        } catch {
            // The form shows it.
        }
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
    <DialogContent>
        {#if !type}
            <DialogHeader>
                <DialogTitle>Add notification channel</DialogTitle>
            </DialogHeader>
            <DialogPanel>
                <ServicePicker onpick={pick} />
            </DialogPanel>
        {:else}
            <DialogHeader>
                <DialogTitle class="flex items-center gap-2.5">
                    {#if !saved}
                        <Button
                            size="icon-sm"
                            variant="ghost"
                            class="-ms-1.5"
                            aria-label="Pick another service"
                            disabled={saveState.isPending}
                            onclick={() => pick(null)}
                        >
                            <ArrowLeft aria-hidden="true" />
                        </Button>
                    {/if}
                    <ServiceIcon {type} class="size-5.5" />
                    <span class="min-w-0 truncate">
                        {saved?.name ?? channelTypes[type].label}
                    </span>
                </DialogTitle>
            </DialogHeader>
            <DialogPanel>
                {#if saveState.isError}
                    <Alert variant="error" class="mb-4" role="alert">
                        <AlertDescription>
                            {saveState.error.message}
                        </AlertDescription>
                    </Alert>
                {/if}
                <form
                    id="notification-channel-form"
                    method="POST"
                    class="space-y-4"
                    onsubmit={save}
                >
                    <Field>
                        <Label for="notification-name" required>
                            Name
                        </Label>
                        <Input
                            id="notification-name"
                            bind:value={name}
                            placeholder="#deployments"
                            autocomplete="off"
                            maxlength={100}
                            disabled={saveState.isPending}
                        />
                    </Field>
                    {#each fields as field (`${type}:${field.key}`)}
                        <Field>
                            <Label
                                for={`notification-${field.key}`}
                                required={!saved && !field.optional}
                            >
                                {field.label}
                            </Label>
                            <Input
                                id={`notification-${field.key}`}
                                bind:value={values[field.key]}
                                type={field.secret
                                    ? "password"
                                    : "text"}
                                class="font-mono"
                                placeholder={placeholder(field)}
                                autocomplete="off"
                                maxlength={2048}
                                disabled={saveState.isPending}
                            />
                            {#if field.hint && !saved}
                                <FieldDescription>
                                    {field.hint}
                                </FieldDescription>
                            {/if}
                        </Field>
                    {/each}
                    <div class="space-y-2">
                        <p class="text-sm leading-4 font-medium">
                            Send when
                        </p>
                        <EventPicker
                            bind:events
                            disabled={saveState.isPending}
                        />
                    </div>
                </form>
            </DialogPanel>
            <DialogFooter>
                {#if saved}
                    {@const { id: channelId } = saved}
                    <Button
                        variant="outline"
                        class="sm:me-auto"
                        loading={testState.isPending}
                        disabled={saveState.isPending}
                        onclick={() =>
                            testState.mutate({ channelId })}
                    >
                        Send test
                    </Button>
                {/if}
                <Button
                    type="submit"
                    form="notification-channel-form"
                    loading={saveState.isPending}
                    disabled={!valid || saveState.isPending}
                >
                    {saved ? "Save" : "Add channel"}
                </Button>
            </DialogFooter>
        {/if}
    </DialogContent>
</Dialog>
