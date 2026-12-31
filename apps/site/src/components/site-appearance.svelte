<script module lang="ts">
    export type AppearanceProps = {
        theme: string;
        accent: string;
        accents: { value: string; label: string; color: string }[];
        ontheme: (value: string) => void;
        onaccent: (value: string) => void;
    };
</script>

<script lang="ts">
    import Monitor from "$lib/lunicons/MonitorIcon.svelte";
    import Moon from "$lib/lunicons/MoonIcon.svelte";
    import Sun from "$lib/lunicons/SunIcon.svelte";
    import {
        ToggleGroup,
        ToggleGroupItem,
    } from "$lib/components/ui/toggle-group";

    // Like the web app's user menu (theme) and Preferences (accent). The blur is for the phone menu's dither.
    let {
        theme,
        accent,
        accents,
        ontheme,
        onaccent,
    }: AppearanceProps = $props();

    // The web app's theme switcher (apps/web/src/lib/components/theme-switcher.svelte).
    const themes = [
        { value: "dark", label: "Dark", icon: Moon },
        { value: "light", label: "Light", icon: Sun },
        { value: "system", label: "System", icon: Monitor },
    ] as const;
</script>

<div class="flex items-center justify-between gap-6">
    <span class="text-sm">Theme</span>
    <ToggleGroup
        variant="outline"
        size="sm"
        aria-label="Theme"
        class="rounded-lg max-lg:backdrop-blur-md"
        value={[theme]}
        onValueChange={(next) => {
            // Pressing the active button would clear the group; keep the current theme then.
            if (next[0]) ontheme(next[0]);
        }}
    >
        {#each themes as option (option.value)}
            {@const Icon = option.icon}
            <ToggleGroupItem
                value={option.value}
                aria-label={option.label}
                title={option.label}
            >
                <Icon aria-hidden="true" />
            </ToggleGroupItem>
        {/each}
    </ToggleGroup>
</div>
<div
    class="flex flex-wrap items-center justify-between gap-x-6 gap-y-2"
>
    <span class="text-sm">Accent</span>
    <ToggleGroup
        variant="outline"
        size="sm"
        aria-label="Accent color"
        class="rounded-lg max-lg:backdrop-blur-md"
        value={[accent]}
        onValueChange={(next) => {
            if (next[0]) onaccent(next[0]);
        }}
    >
        {#each accents as option (option.value)}
            <ToggleGroupItem
                value={option.value}
                aria-label={option.label}
                title={option.label}
            >
                <span
                    class="size-3.5 rounded-full border border-foreground/16"
                    style:background={option.color}
                ></span>
            </ToggleGroupItem>
        {/each}
    </ToggleGroup>
</div>
