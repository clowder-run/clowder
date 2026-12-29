<script lang="ts">
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import {
        AlertDialog,
        AlertDialogContent,
        AlertDialogDescription,
        AlertDialogFooter,
        AlertDialogHeader,
        AlertDialogTitle,
    } from "$lib/components/ui/alert-dialog";
    import { Button, HoldButton } from "$lib/components/ui/button";

    let {
        open = $bindable(false),
        title,
        description,
        confirmLabel,
        pending = false,
        disabled = false,
        error = "",
        onconfirm,
    }: {
        open?: boolean;
        title: string;
        description: string;
        /** Starts with a verb: the button says to hold to do it. */
        confirmLabel: string;
        pending?: boolean;
        /** It can't be confirmed yet; the description says why. */
        disabled?: boolean;
        error?: string;
        onconfirm: () => void;
    } = $props();
</script>

<AlertDialog bind:open>
    <AlertDialogContent>
        <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription class="break-words">
                {description}
            </AlertDialogDescription>
        </AlertDialogHeader>
        {#if error}
            <div class="px-6">
                <Alert variant="error">
                    <AlertDescription>{error}</AlertDescription>
                </Alert>
            </div>
        {/if}
        <AlertDialogFooter>
            <Button
                variant="outline"
                disabled={pending}
                onclick={() => (open = false)}
            >
                Cancel
            </Button>
            <HoldButton
                variant="destructive"
                loading={pending}
                {disabled}
                onhold={() => {
                    // The button outlives a dismissal by the exit transition.
                    if (open) onconfirm();
                }}
            >
                Hold to {confirmLabel.charAt(0).toLowerCase() +
                    confirmLabel.slice(1)}
            </HoldButton>
        </AlertDialogFooter>
    </AlertDialogContent>
</AlertDialog>
