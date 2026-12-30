<script lang="ts">
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Field } from "$lib/components/ui/field";
    import { FramePanel } from "$lib/components/ui/frame";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { toastManager } from "$lib/components/ui/toast";
    import { isForbidden } from "$lib/api/errors";
    import { orpc, queryClient } from "$lib/api/orpc";
    import { registryLabel } from "@clowder/config/image-reference";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import Ellipsis from "$lib/lunicons/MoreHorizontalIcon.svelte";
    import Trash2 from "$lib/lunicons/TrashIcon.svelte";
    import { parseAsString, useQueryState } from "nuqs-svelte";
    import ConfirmDialog from "./confirm-dialog.svelte";
    import SettingsSection from "./settings-section.svelte";

    const loginsQuery = createQuery(() =>
        orpc.registries.list.queryOptions(),
    );

    function refresh() {
        // Which private images have an update depends on the logins.
        void queryClient.invalidateQueries({
            queryKey: orpc.resources.listImageUpdates.key(),
        });

        return queryClient.invalidateQueries({
            queryKey: orpc.registries.list.key(),
        });
    }

    // `new`, or the id of the login to replace.
    const editing = useQueryState("registryLogin", parseAsString);

    const edited = $derived(
        loginsQuery.data?.find(({ id }) => id === editing.current),
    );

    let registry = $derived(
        edited ? registryLabel(edited.registry) : "",
    );

    let username = $derived(edited?.username ?? "");

    let password = $state("");

    const valid = $derived(
        Boolean(registry.trim() && username.trim() && password),
    );

    const saveState = createMutation(() =>
        orpc.registries.save.mutationOptions({
            onSuccess: async ({ name, checked }) => {
                close();

                if (!checked)
                    toastManager.add({
                        type: "warning",
                        title: "Login saved without a check",
                        description: `${registryLabel(name)} doesn't ask for a login until an image is pulled.`,
                    });

                await refresh();
            },
        }),
    );

    function open(id: string) {
        // What was typed for the last new one; replacing one fills in its own.
        registry = "";
        username = "";
        password = "";
        saveState.reset();
        void editing.set(id);
    }

    function close() {
        password = "";
        void editing.set(null);
    }

    function save(event: SubmitEvent) {
        event.preventDefault();

        if (!valid || saveState.isPending) return;

        saveState.mutate({
            registry: edited?.registry ?? registry,
            username,
            password,
        });
    }

    let removeId = $state("");

    let removeOpen = $state(false);

    const removed = $derived(
        loginsQuery.data?.find(({ id }) => id === removeId),
    );

    const removeState = createMutation(() =>
        orpc.registries.remove.mutationOptions({
            onSuccess: async () => {
                removeOpen = false;
                await refresh();
            },
        }),
    );

    function askRemove(loginId: string) {
        removeId = loginId;
        removeState.reset();
        removeOpen = true;
    }
</script>

{#if !isForbidden(loginsQuery.error)}
    <SettingsSection
        title="Registry logins"
        count={loginsQuery.data?.length}
        error={loginsQuery.error?.message}
        loading={loginsQuery.isPending}
    >
        {#snippet actions()}
            <Button
                size="xs"
                variant="outline"
                aria-label="Add registry login"
                onclick={() => open("new")}
            >
                Add
            </Button>
        {/snippet}
        {#if loginsQuery.data?.length}
            <FramePanel class="p-0">
                <ul class="divide-y text-sm">
                    {#each loginsQuery.data as login (login.id)}
                        {@const name = registryLabel(login.registry)}
                        <li
                            class="flex min-h-11 items-center justify-between gap-3 px-3.5"
                        >
                            <span class="truncate" title={name}>
                                {name}
                            </span>
                            <span
                                class="ml-auto truncate text-muted-foreground"
                                title={login.username}
                            >
                                {login.username}
                            </span>
                            {#if !login.readable}
                                <Badge
                                    variant="error"
                                    class="shrink-0"
                                >
                                    Save again
                                </Badge>
                            {/if}
                            <Menu>
                                <MenuTrigger
                                    class={[
                                        buttonVariants({
                                            variant: "ghost",
                                            size: "icon-sm",
                                        }),
                                        "shrink-0 text-muted-foreground",
                                    ]}
                                    aria-label="Actions for {name}"
                                >
                                    <Ellipsis aria-hidden="true" />
                                </MenuTrigger>
                                <MenuPopup align="end">
                                    <MenuItem
                                        onclick={() => open(login.id)}
                                    >
                                        Replace
                                    </MenuItem>
                                    <MenuItem
                                        variant="destructive"
                                        onclick={() =>
                                            askRemove(login.id)}
                                    >
                                        <Trash2 aria-hidden="true" />
                                        Remove
                                    </MenuItem>
                                </MenuPopup>
                            </Menu>
                        </li>
                    {/each}
                </ul>
            </FramePanel>
        {/if}
    </SettingsSection>
{/if}

<Dialog
    bind:open={
        () => editing.current === "new" || edited !== undefined,
        (isOpen) => {
            if (!isOpen) close();
        }
    }
>
    <DialogContent>
        <DialogHeader>
            <DialogTitle>
                {edited ? "Replace" : "Add"} registry login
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
                id="registry-login-form"
                method="POST"
                class="space-y-4"
                onsubmit={save}
            >
                <Field>
                    <Label for="registry-login-host" required>
                        Registry
                    </Label>
                    <Input
                        id="registry-login-host"
                        bind:value={registry}
                        placeholder="ghcr.io"
                        autocomplete="off"
                        autocapitalize="none"
                        spellcheck="false"
                        maxlength={255}
                        disabled={Boolean(edited) ||
                            saveState.isPending}
                    />
                </Field>
                <Field>
                    <Label for="registry-login-username" required>
                        Username
                    </Label>
                    <Input
                        id="registry-login-username"
                        bind:value={username}
                        autocomplete="off"
                        autocapitalize="none"
                        spellcheck="false"
                        maxlength={255}
                        disabled={saveState.isPending}
                    />
                </Field>
                <Field>
                    <Label for="registry-login-password" required>
                        Password or access token
                    </Label>
                    <Input
                        id="registry-login-password"
                        type="password"
                        bind:value={password}
                        autocomplete="new-password"
                        maxlength={4096}
                        disabled={saveState.isPending}
                    />
                </Field>
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                type="submit"
                form="registry-login-form"
                loading={saveState.isPending}
                disabled={!valid || saveState.isPending}
            >
                Save login
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>

<ConfirmDialog
    bind:open={removeOpen}
    title={`Remove the login for ${removed ? registryLabel(removed.registry) : "this registry"}?`}
    description="Deployments and builds can't pull its private images anymore. Running services keep running."
    confirmLabel="Remove login"
    pending={removeState.isPending}
    error={removeState.error?.message ?? ""}
    onconfirm={() => removeState.mutate({ loginId: removeId })}
/>
