<script lang="ts">
    import {
        settingsTabs,
        tabParser,
    } from "$lib/components/settings/settings-tabs";
    import LazyError from "$lib/components/shared/lazy-error.svelte";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { Lazy } from "$lib/lazy.svelte";
    import { useQueryState } from "nuqs-svelte";

    let { data } = $props();

    const organization = $derived(
        data.organizations.find(
            (item) => item.id === data.activeOrganizationId,
        ),
    );

    const tab = useQueryState(
        "tab",
        tabParser.withOptions({
            history: "push",
            shallow: true,
            scroll: false,
        }),
    );

    const tabs = $derived(settingsTabs(organization));

    const active = $derived(
        (tabs.find(({ id }) => id === tab.current) ?? tabs[0])!.id,
    );

    const organizationTab = new Lazy(
        () =>
            import("$lib/components/settings/organization-tab.svelte"),
    );

    const accountTab = new Lazy(
        () => import("$lib/components/settings/account-tab.svelte"),
    );

    const auditLogTab = new Lazy(
        () =>
            import("$lib/components/settings/organization-audit-log.svelte"),
    );

    const slot = $derived(
        {
            organization: organizationTab,
            account: accountTab,
            "audit-log": auditLogTab,
        }[active],
    );

    $effect(() => {
        slot.load();
    });
</script>

<svelte:head><title>Settings / Clowder</title></svelte:head>

<div class="w-full pt-4">
    <div
        class="no-scrollbar mb-4 flex gap-8 overflow-x-auto border-b"
        role="tablist"
        aria-label="Settings"
    >
        {#each tabs as { id, label } (id)}
            <button
                type="button"
                role="tab"
                aria-selected={active === id}
                class={[
                    "relative shrink-0 pb-3 text-base transition-colors",
                    active === id
                        ? "text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-foreground"
                        : "text-muted-foreground hover:text-foreground",
                ]}
                onclick={() =>
                    void tab.set(id === tabs[0]!.id ? null : id)}
            >
                {label}
            </button>
        {/each}
    </div>

    <div role="tabpanel">
        {#if slot.error}
            <LazyError
                error={slot.error}
                onretry={() => slot.retry()}
            />
        {:else if active === "organization" && organization && organizationTab.current}
            <organizationTab.current
                {organization}
                user={data.user}
            />
        {:else if active === "account" && accountTab.current}
            <accountTab.current user={data.user} />
        {:else if active === "audit-log" && auditLogTab.current}
            <auditLogTab.current />
        {:else}
            <Skeleton loading label="Loading settings">
                <div class="h-96 rounded-2xl border p-5">
                    <h2 class="font-semibold">Members</h2>
                    <p class="mt-2 text-sm">Name, role and joined</p>
                </div>
            </Skeleton>
        {/if}
    </div>
</div>
