<script lang="ts">
    import { Button } from "$lib/components/ui/button";
    import { FramePanel } from "$lib/components/ui/frame";
    import { isOwner } from "@clowder/db/roles";
    import { parseAsString, useQueryState } from "nuqs-svelte";
    import OrganizationApiKeys from "./organization-api-keys.svelte";
    import OrganizationDanger from "./organization-danger.svelte";
    import OrganizationDialog from "./organization-dialog.svelte";
    import OrganizationMembers from "./organization-members.svelte";
    import OrganizationRegistryLogins from "./organization-registry-logins.svelte";
    import OrganizationSandboxImages from "./organization-sandbox-images.svelte";
    import OrganizationSso from "./organization-sso.svelte";
    import SettingsRow from "./settings-row.svelte";
    import SettingsSection from "./settings-section.svelte";

    let {
        organization,
        user,
    }: {
        organization: {
            id: string;
            name: string;
            slug: string;
            role: string;
        };
        user: { email: string; role?: string | null };
    } = $props();

    const canManage = $derived(isOwner(organization.role));

    const dialog = useQueryState("dialog", parseAsString);
</script>

<div class="@container">
    <div
        class="grid grid-cols-1 gap-4 @4xl:grid-cols-[minmax(0,1fr)_19rem]"
    >
        <div class="min-w-0 space-y-4">
            <OrganizationMembers
                organizationId={organization.id}
                currentUserEmail={user.email}
                {canManage}
            />
            {#if canManage}
                <OrganizationApiKeys {organization} />
            {/if}
        </div>
        <div class="min-w-0 space-y-4">
            <SettingsSection title="Organization">
                {#snippet actions()}
                    {#if canManage}
                        <Button
                            size="xs"
                            variant="outline"
                            aria-label="Edit organization"
                            onclick={() =>
                                void dialog.set("edit-organization")}
                        >
                            Edit
                        </Button>
                    {/if}
                {/snippet}
                <FramePanel class="p-0">
                    <ul class="divide-y text-sm">
                        <SettingsRow label="Name">
                            <span
                                class="truncate"
                                title={organization.name}
                            >
                                {organization.name}
                            </span>
                        </SettingsRow>
                        <SettingsRow label="Slug">
                            <span
                                class="truncate font-mono text-[13px]"
                                title={organization.slug}
                            >
                                {organization.slug}
                            </span>
                        </SettingsRow>
                        <SettingsRow label="Your role">
                            <span class="capitalize">
                                {organization.role}
                            </span>
                        </SettingsRow>
                    </ul>
                </FramePanel>
            </SettingsSection>
            <!-- Only instance admins configure single sign-on; see the oidc router. -->
            {#if user.role === "admin"}
                <OrganizationSso />
            {/if}
            <OrganizationRegistryLogins />
            <OrganizationSandboxImages />
        </div>
        {#if canManage}
            <div class="@4xl:col-span-2">
                <OrganizationDanger {organization} />
            </div>
        {/if}
    </div>
</div>

{#if canManage && dialog.current === "edit-organization"}
    <OrganizationDialog
        {organization}
        onclose={() => void dialog.set(null)}
    />
{/if}
