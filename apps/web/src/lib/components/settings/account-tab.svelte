<script lang="ts">
    import AccentSwitcher from "$lib/components/accent-switcher.svelte";
    import PersonAvatar from "$lib/components/shared/person-avatar.svelte";
    import ThemeSwitcher from "$lib/components/theme-switcher.svelte";
    import { Button } from "$lib/components/ui/button";
    import { FramePanel } from "$lib/components/ui/frame";
    import { parseAsString, useQueryState } from "nuqs-svelte";
    import ProfileDialog from "./profile-dialog.svelte";
    import SessionSettings from "./session-settings.svelte";
    import SettingsRow from "./settings-row.svelte";
    import SettingsSection from "./settings-section.svelte";

    let {
        user,
    }: {
        user: { name: string; email: string; image?: string | null };
    } = $props();

    const dialog = useQueryState("dialog", parseAsString);
</script>

<div class="space-y-4">
    <div class="grid gap-4 lg:grid-cols-2">
        <SettingsSection title="Profile">
            {#snippet actions()}
                <Button
                    size="sm"
                    variant="outline"
                    aria-label="Edit profile"
                    onclick={() => void dialog.set("edit-profile")}
                >
                    Edit
                </Button>
            {/snippet}
            <FramePanel class="flex-1 p-0">
                <ul class="divide-y text-sm">
                    <SettingsRow label="Name">
                        <PersonAvatar
                            name={user.name}
                            image={user.image}
                            class="size-6"
                        />
                        <span class="truncate" title={user.name}>
                            {user.name}
                        </span>
                    </SettingsRow>
                    <SettingsRow label="Email">
                        <span class="truncate" title={user.email}>
                            {user.email}
                        </span>
                    </SettingsRow>
                </ul>
            </FramePanel>
        </SettingsSection>
        <SettingsSection title="Appearance">
            <FramePanel class="flex-1 p-0">
                <ul class="divide-y text-sm">
                    <SettingsRow label="Theme">
                        <ThemeSwitcher />
                    </SettingsRow>
                    <SettingsRow label="Accent">
                        <AccentSwitcher />
                    </SettingsRow>
                </ul>
            </FramePanel>
        </SettingsSection>
    </div>
    <SessionSettings />
</div>

{#if dialog.current === "edit-profile"}
    <ProfileDialog {user} onclose={() => void dialog.set(null)} />
{/if}
