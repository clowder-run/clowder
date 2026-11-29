<script lang="ts">
    import ConnectionField from "$lib/components/clusters/connection-field.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import { Card, CardPanel } from "$lib/components/ui/card";
    import {
        Dialog,
        DialogContent,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import {
        Empty,
        EmptyHeader,
        EmptyMedia,
        EmptyTitle,
    } from "$lib/components/ui/empty";
    import {
        Field,
        FieldDescription,
    } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { Separator } from "$lib/components/ui/separator";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { Switch } from "$lib/components/ui/switch";
    import { orpc, queryClient } from "$lib/api/orpc";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { parseAsString, useQueryState } from "nuqs-svelte";
    import Ellipsis from "phosphor-svelte/lib/DotsThreeIcon";
    import IdentificationCard from "phosphor-svelte/lib/IdentificationCardIcon";
    import PencilSimple from "phosphor-svelte/lib/PencilSimpleIcon";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import Trash2 from "phosphor-svelte/lib/TrashIcon";
    import ConfirmDialog from "./confirm-dialog.svelte";
    import SettingsSection from "./settings-section.svelte";

    const providersQuery = createQuery(() =>
        orpc.oidc.list.queryOptions(),
    );

    const providers = $derived(providersQuery.data?.providers ?? []);

    async function refresh() {
        await queryClient.invalidateQueries({
            queryKey: orpc.oidc.list.key(),
        });
    }

    // The id of the provider in the dialog; a fresh one for a new provider.
    const editing = useQueryState("ssoProvider", parseAsString);

    const existing = $derived(
        providers.find((provider) => provider.id === editing.current),
    );

    let name = $state("");

    let issuer = $state("");

    let clientId = $state("");

    let clientSecret = $state("");

    let domains = $state("");

    let enabled = $state(true);

    let allowPasswordLogin = $state(true);

    let linkAccounts = $state(false);

    const domainList = $derived(
        domains
            .split(/[\s,]+/u)
            .map((domain) => domain.trim())
            .filter(Boolean),
    );

    const valid = $derived(
        name.trim() !== "" &&
            issuer.trim() !== "" &&
            clientId.trim() !== "" &&
            (existing !== undefined || clientSecret.trim() !== "") &&
            domainList.length > 0,
    );

    const saveState = createMutation(() =>
        orpc.oidc.save.mutationOptions({
            onSuccess: async () => {
                editing.set(null);
                await refresh();
            },
        }),
    );

    // The form fills from the URL's provider id, so a reload keeps the dialog's contents.
    let filledFor: string | null = null;

    $effect(() => {
        const id = editing.current;

        if (id === null) filledFor = null;

        if (
            id === null ||
            id === filledFor ||
            !providersQuery.isSuccess
        )
            return;
        filledFor = id;

        const provider = providers.find((item) => item.id === id);

        name = provider?.name ?? "";
        issuer = provider?.issuer ?? "";
        clientId = provider?.clientId ?? "";
        clientSecret = "";
        domains = provider?.domains.join(", ") ?? "";
        enabled = provider?.enabled ?? true;
        allowPasswordLogin = provider?.allowPasswordLogin ?? true;
        linkAccounts = provider?.linkAccounts ?? false;
        saveState.reset();
    });

    function openEditor(
        provider: (typeof providers)[number] | undefined,
    ) {
        editing.set(provider?.id ?? crypto.randomUUID());
    }

    function save(submit: SubmitEvent) {
        submit.preventDefault();

        if (!valid || saveState.isPending || !editing.current) return;

        saveState.mutate({
            id: editing.current,
            name: name.trim(),
            issuer: issuer.trim(),
            clientId: clientId.trim(),
            clientSecret: clientSecret.trim() || undefined,
            domains: domainList,
            enabled,
            allowPasswordLogin,
            linkAccounts,
        });
    }

    let removeId = $state("");

    let removeOpen = $state(false);

    const removeState = createMutation(() =>
        orpc.oidc.remove.mutationOptions({
            onSuccess: async () => {
                removeOpen = false;
                await refresh();
            },
        }),
    );

    function askRemove(id: string) {
        removeId = id;
        removeState.reset();
        removeOpen = true;
    }
</script>

<SettingsSection
    title="Single sign-on"
    description="People with an email on a provider's domains sign in through it and join this organization."
    count={providersQuery.data
        ? `${providers.length} ${providers.length === 1 ? "provider" : "providers"}`
        : undefined}
>
    {#snippet actions()}
        <Button onclick={() => openEditor(undefined)}>
            <Plus class="size-4" aria-hidden="true" />
            Add provider
        </Button>
    {/snippet}
    {#if providersQuery.isError}
        <Alert variant="error">
            <AlertDescription>
                {providersQuery.error.message}
            </AlertDescription>
        </Alert>
    {:else if providersQuery.isSuccess && providers.length === 0}
        <Empty class="rounded-xl border border-dashed border-border">
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <IdentificationCard aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No sign-in providers yet</EmptyTitle>
            </EmptyHeader>
        </Empty>
    {:else}
        <Card>
            <CardPanel class="p-0">
                {#if providersQuery.isPending}
                    <Skeleton
                        loading
                        count={2}
                        gap={1}
                        label="Loading sign-in providers"
                    >
                        <div class="flex items-center gap-3 p-3">
                            <span
                                class="size-10 shrink-0 rounded-full"
                            ></span>
                            <span class="text-sm">
                                Identity provider
                            </span>
                        </div>
                    </Skeleton>
                {:else}
                    <ul>
                        {#each providers as provider, index (provider.id)}
                            <li class="min-w-0">
                                {#if index > 0}<Separator />{/if}
                                <div
                                    class="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 p-3"
                                    class:opacity-64={!provider.enabled}
                                >
                                    <span
                                        class="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
                                    >
                                        <IdentificationCard
                                            class="size-5"
                                            aria-hidden="true"
                                        />
                                    </span>
                                    <div class="min-w-0">
                                        <h3
                                            class="flex min-w-0 items-center gap-2 text-sm font-medium leading-5"
                                        >
                                            <span class="truncate">
                                                {provider.name}
                                            </span>
                                            {#if !provider.enabled}
                                                <Badge
                                                    variant="secondary"
                                                >
                                                    Off
                                                </Badge>
                                            {/if}
                                        </h3>
                                        <p
                                            class="mt-1 truncate text-xs leading-5 text-muted-foreground"
                                        >
                                            {provider.domains.join(
                                                ", ",
                                            )} · {provider.allowPasswordLogin
                                                ? "Passwords allowed"
                                                : "SSO only"}
                                        </p>
                                    </div>
                                    <Menu>
                                        <MenuTrigger
                                            class={buttonVariants({
                                                variant: "ghost",
                                                size: "icon-sm",
                                            })}
                                            aria-label={`Actions for ${provider.name}`}
                                        >
                                            <Ellipsis
                                                class="size-4"
                                                aria-hidden="true"
                                            />
                                        </MenuTrigger>
                                        <MenuPopup align="end">
                                            <MenuItem
                                                onclick={() =>
                                                    openEditor(
                                                        provider,
                                                    )}
                                            >
                                                <PencilSimple
                                                    aria-hidden="true"
                                                />
                                                Edit
                                            </MenuItem>
                                            <MenuItem
                                                variant="destructive"
                                                onclick={() =>
                                                    askRemove(
                                                        provider.id,
                                                    )}
                                            >
                                                <Trash2
                                                    aria-hidden="true"
                                                />
                                                Remove
                                            </MenuItem>
                                        </MenuPopup>
                                    </Menu>
                                </div>
                            </li>
                        {/each}
                    </ul>
                {/if}
            </CardPanel>
        </Card>
    {/if}
</SettingsSection>

<Dialog
    open={editing.current !== null}
    onOpenChange={(open) => {
        if (!open) editing.set(null);
    }}
>
    <DialogContent>
        <DialogHeader>
            <DialogTitle>
                {existing
                    ? `Edit ${existing.name}`
                    : "Add sign-in provider"}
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
                id="sso-form"
                method="POST"
                class="space-y-4"
                onsubmit={save}
            >
                {#if providersQuery.data && editing.current}
                    <ConnectionField
                        label="Redirect URI"
                        value={`${providersQuery.data.callbackUrlPrefix}${editing.current}`}
                    />
                {/if}
                <Field>
                    <Label for="sso-name" required>Name</Label>
                    <Input
                        id="sso-name"
                        bind:value={name}
                        placeholder="Okta"
                        autocomplete="off"
                        maxlength={80}
                        disabled={saveState.isPending}
                    />
                    <FieldDescription>
                        Shown on the login button.
                    </FieldDescription>
                </Field>
                <Field>
                    <Label for="sso-issuer" required>
                        Issuer URL
                    </Label>
                    <Input
                        id="sso-issuer"
                        bind:value={issuer}
                        type="url"
                        class="font-mono"
                        placeholder="https://id.example.com"
                        autocomplete="off"
                        maxlength={2048}
                        disabled={saveState.isPending}
                    />
                </Field>
                <Field>
                    <Label for="sso-client-id" required>
                        Client ID
                    </Label>
                    <Input
                        id="sso-client-id"
                        bind:value={clientId}
                        class="font-mono"
                        autocomplete="off"
                        maxlength={512}
                        disabled={saveState.isPending}
                    />
                </Field>
                <Field>
                    <Label
                        for="sso-client-secret"
                        required={!existing}
                    >
                        Client secret
                    </Label>
                    <Input
                        id="sso-client-secret"
                        bind:value={clientSecret}
                        type="password"
                        class="font-mono"
                        placeholder={existing
                            ? "Leave empty to keep the current secret"
                            : ""}
                        autocomplete="off"
                        maxlength={2048}
                        disabled={saveState.isPending}
                    />
                </Field>
                <Field>
                    <Label for="sso-domains" required>
                        Email domains
                    </Label>
                    <Input
                        id="sso-domains"
                        bind:value={domains}
                        placeholder="example.com, example.org"
                        autocomplete="off"
                        disabled={saveState.isPending}
                    />
                </Field>
                <div class="flex items-center justify-between gap-4">
                    <Label for="sso-enabled">Enabled</Label>
                    <Switch
                        id="sso-enabled"
                        bind:checked={enabled}
                        disabled={saveState.isPending}
                    />
                </div>
                <div class="flex items-center justify-between gap-4">
                    <div>
                        <Label for="sso-password">
                            Allow password sign-in
                        </Label>
                        <p
                            id="sso-password-description"
                            class="text-xs text-muted-foreground"
                        >
                            Instance admins can always use their
                            password.
                        </p>
                    </div>
                    <Switch
                        id="sso-password"
                        aria-describedby="sso-password-description"
                        bind:checked={allowPasswordLogin}
                        disabled={saveState.isPending}
                    />
                </div>
                <div class="flex items-center justify-between gap-4">
                    <div>
                        <Label for="sso-link">
                            Link existing accounts
                        </Label>
                        <p
                            id="sso-link-description"
                            class="text-xs text-muted-foreground"
                        >
                            Signs people into the account that already
                            has their email. Its password keeps
                            working, so only turn on if you trust who
                            created those accounts.
                        </p>
                    </div>
                    <Switch
                        id="sso-link"
                        aria-describedby="sso-link-description"
                        bind:checked={linkAccounts}
                        disabled={saveState.isPending}
                    />
                </div>
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                type="submit"
                form="sso-form"
                loading={saveState.isPending}
                disabled={!valid || saveState.isPending}
            >
                Save
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>

<ConfirmDialog
    bind:open={removeOpen}
    title="Remove this provider?"
    description="Members keep their accounts, but anyone on its domains without a password can no longer sign in."
    confirmLabel="Remove"
    pending={removeState.isPending}
    error={removeState.error?.message ?? ""}
    onconfirm={() => removeState.mutate({ id: removeId })}
/>
