<script lang="ts">
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import {
        InputGroup,
        InputGroupAddon,
        InputGroupInput,
    } from "$lib/components/ui/input-group";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
    } from "$lib/components/ui/select";
    import type {
        BuildSettings,
        BuildWith,
    } from "@clowder/uncloud/build-settings";
    import ArrowSquareOut from "$lib/lunicons/ExternalLinkIcon.svelte";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import MagicWand from "$lib/lunicons/MagicWandIcon.svelte";
    import Package from "$lib/lunicons/PackageIcon.svelte";
    import type { Component } from "svelte";
    import SettingsTitle from "./settings-title.svelte";

    let {
        service,
        settings,
        disabled,
        save,
    }: {
        service: string;
        /** The service's build settings as saved. */
        settings: BuildSettings;
        disabled: boolean;
        /** Resolves to whether it saved. */
        save: (settings: BuildSettings) => Promise<boolean>;
    } = $props();

    const builders: {
        value: BuildWith;
        label: string;
        description: string;
        docs: string;
        icon?: Component;
        /** A brand logo under static/icons, shown instead of `icon`. */
        logo?: string;
    }[] = [
        {
            value: "auto",
            label: "Auto",
            description:
                "The directory's Dockerfile when it has one, else Railpack.",
            docs: "https://clowder.run/docs/deploy/builds",
            icon: MagicWand,
        },
        {
            value: "railpack",
            label: "Railpack",
            description:
                "Detects the language and framework, and builds the app.",
            docs: "https://railpack.com",
            icon: Package,
        },
        {
            value: "dockerfile",
            label: "Dockerfile",
            description: "Builds a Dockerfile with BuildKit.",
            docs: "https://docs.docker.com/build/concepts/dockerfile/",
            logo: "/icons/docker.svg",
        },
    ];

    const current = $derived(
        builders.find(({ value }) => value === settings.buildWith) ??
            builders[0]!,
    );

    type Key =
        | "context"
        | "dockerfile"
        | "install"
        | "build"
        | "start";

    // What each field holds while edited; it follows the saved value again once saved.
    let edits = $state<Partial<Record<Key, string>>>({});

    async function saveField(key: Key) {
        const value = edits[key];

        if (value === undefined) return;

        // A failed save keeps the edit, so nothing typed is lost.
        if (await save({ ...settings, [key]: value }))
            delete edits[key];
    }
</script>

{#snippet builderOption(option: (typeof builders)[number])}
    <span class="flex min-w-0 items-start gap-3 py-1">
        {#if option.logo}
            <img
                src={option.logo}
                alt=""
                class="mt-0.5 size-4 shrink-0"
            />
        {:else if option.icon}
            <option.icon
                class="mt-0.5 size-4 shrink-0 text-muted-foreground"
                aria-hidden="true"
            />
        {/if}
        <span class="flex min-w-0 flex-col items-start gap-1">
            <span class="flex items-center gap-2 text-sm font-medium">
                {option.label}
                {#if option.value === "auto"}
                    <Badge variant="info">Default</Badge>
                {/if}
            </span>
            <span class="text-xs text-muted-foreground">
                {option.description}
            </span>
        </span>
    </span>
{/snippet}

{#snippet field(
    key: Key,
    title: string,
    description: string,
    placeholder: string,
)}
    <form
        onsubmit={(event) => {
            event.preventDefault();
            void saveField(key);
        }}
    >
        <SettingsTitle text={title} {description} />
        <InputGroup class="mt-3">
            <InputGroupInput
                class="font-mono"
                aria-label={title}
                {placeholder}
                {disabled}
                bind:value={
                    () => edits[key] ?? settings[key],
                    (value) => (edits[key] = value)
                }
            />
            {#if edits[key] !== undefined && edits[key] !== settings[key]}
                <InputGroupAddon align="inline-end">
                    <Button
                        type="submit"
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Save {title.toLowerCase()}"
                        {disabled}
                    >
                        <Check class="size-4" aria-hidden="true" />
                    </Button>
                </InputGroupAddon>
            {/if}
        </InputGroup>
    </form>
{/snippet}

<div>
    <div class="flex items-center justify-between gap-4">
        <SettingsTitle text="Builder" />
        <a
            href={current.docs}
            target="_blank"
            rel="noreferrer"
            class="flex items-center gap-1 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
            Docs
            <ArrowSquareOut class="size-3" aria-hidden="true" />
        </a>
    </div>
    <Select
        value={settings.buildWith}
        items={builders}
        {disabled}
        onValueChange={(next) => {
            const option = builders.find(
                ({ value }) => value === next,
            );

            if (option && option.value !== settings.buildWith)
                void save({ ...settings, buildWith: option.value });
        }}
    >
        <SelectTrigger
            class="mt-3 h-auto rounded-md bg-muted/60 px-4 py-3"
            aria-label="Builder of {service}"
        >
            {@render builderOption(current)}
        </SelectTrigger>
        <SelectContent>
            {#each builders as option (option.value)}
                <SelectItem value={option.value} label={option.label}>
                    {@render builderOption(option)}
                </SelectItem>
            {/each}
        </SelectContent>
    </Select>
</div>

{@render field(
    "context",
    "Root Directory",
    "The directory to build, relative to the Compose file.",
    ".",
)}

{#if settings.buildWith === "dockerfile"}
    {@render field(
        "dockerfile",
        "Dockerfile Path",
        "Relative to the root directory.",
        "Dockerfile",
    )}
{:else if settings.buildWith === "railpack"}
    {@render field(
        "install",
        "Custom Install Command",
        "Overrides the install command Railpack detects.",
        "npm ci",
    )}
    {@render field(
        "build",
        "Custom Build Command",
        "Overrides the build command Railpack detects.",
        "npm run build",
    )}
    {@render field(
        "start",
        "Custom Start Command",
        "Overrides the command the app starts with.",
        "npm start",
    )}
{/if}
