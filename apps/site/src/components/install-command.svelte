<script lang="ts">
    import { buttonVariants } from "$lib/components/ui/button";

    const installCommand =
        "curl -fsSL https://clowder.run/install.sh | bash";

    let status = $state<"idle" | "copied" | "failed">("idle");

    let timer: ReturnType<typeof setTimeout> | undefined;

    async function copy() {
        try {
            await navigator.clipboard.writeText(installCommand);
            status = "copied";
        } catch {
            status = "failed";
        }

        clearTimeout(timer);
        timer = setTimeout(() => (status = "idle"), 1500);
    }
</script>

<div
    class="flex items-center gap-3 rounded-xl border bg-fd-card/60 py-2 pr-2 pl-4 backdrop-blur-sm"
>
    <code
        class="min-w-0 flex-1 overflow-x-auto font-mono text-[13px] whitespace-nowrap"
    >
        {installCommand}
    </code>
    <button
        type="button"
        onclick={copy}
        class={buttonVariants({ variant: "outline" })}
    >
        {status === "copied"
            ? "Copied"
            : status === "failed"
              ? "Copy failed"
              : "Copy"}
    </button>
    <span class="sr-only" aria-live="polite">
        {status === "copied"
            ? "Install command copied to clipboard."
            : status === "failed"
              ? "Failed to copy install command."
              : ""}
    </span>
</div>
