<script lang="ts">
    import { authClient } from "$lib/api/auth-client";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogDescription,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Field } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import { toastManager } from "$lib/components/ui/toast";

    let {
        onclose,
        onchanged,
    }: { onclose: () => void; onchanged: () => void } = $props();

    let currentPassword = $state("");

    let newPassword = $state("");

    let confirmPassword = $state("");

    let pending = $state(false);

    let error = $state("");

    const mismatch = $derived(
        confirmPassword !== "" && newPassword !== confirmPassword,
    );

    async function save(event: SubmitEvent) {
        event.preventDefault();

        if (pending || mismatch) return;
        pending = true;
        error = "";

        try {
            const result = await authClient.changePassword({
                currentPassword,
                newPassword,
                revokeOtherSessions: true,
            });

            if (result.error) {
                error =
                    result.error.message ??
                    "Unable to change your password.";

                return;
            }

            toastManager.add({
                type: "success",
                title: "Password changed",
            });
            onchanged();
            onclose();
        } catch {
            error = "Unable to change your password. Try again.";
        } finally {
            pending = false;
        }
    }
</script>

<Dialog
    bind:open={
        () => true,
        (open) => {
            if (!open && !pending) onclose();
        }
    }
>
    <DialogContent class="sm:max-w-md">
        <DialogHeader>
            <DialogTitle>Change password</DialogTitle>
            <DialogDescription>
                This signs you out of your other sessions.
            </DialogDescription>
        </DialogHeader>
        <form class="contents" onsubmit={save} aria-busy={pending}>
            <DialogPanel class="space-y-4">
                <Field>
                    <Label for="current-password">
                        Current password
                    </Label>
                    <Input
                        id="current-password"
                        type="password"
                        autocomplete="current-password"
                        bind:value={currentPassword}
                        required
                        disabled={pending}
                    />
                </Field>
                <Field>
                    <Label for="new-password">New password</Label>
                    <Input
                        id="new-password"
                        type="password"
                        autocomplete="new-password"
                        bind:value={newPassword}
                        required
                        minlength={8}
                        maxlength={128}
                        disabled={pending}
                    />
                </Field>
                <Field>
                    <Label for="confirm-password">
                        Confirm new password
                    </Label>
                    <Input
                        id="confirm-password"
                        type="password"
                        autocomplete="new-password"
                        bind:value={confirmPassword}
                        required
                        disabled={pending}
                    />
                </Field>
                {#if mismatch || error}
                    <Alert variant="error">
                        <AlertDescription>
                            {mismatch
                                ? "Passwords do not match."
                                : error}
                        </AlertDescription>
                    </Alert>
                {/if}
            </DialogPanel>
            <DialogFooter>
                <Button
                    type="submit"
                    disabled={mismatch}
                    loading={pending}
                >
                    Change password
                </Button>
            </DialogFooter>
        </form>
    </DialogContent>
</Dialog>
