<script lang="ts">
    import { authClient } from "$lib/api/auth-client";
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import {
        Table,
        TableBody,
        TableCell,
        TableHead,
        TableHeader,
        TableRow,
    } from "$lib/components/ui/table";
    import { ago } from "$lib/format";
    import { describeUserAgent } from "$lib/user-agent";
    import Clock from "phosphor-svelte/lib/ClockCounterClockwiseIcon";
    import Globe from "phosphor-svelte/lib/GlobeSimpleIcon";
    import Monitor from "phosphor-svelte/lib/MonitorIcon";
    import { createQuery } from "@tanstack/svelte-query";
    import { parseAsString, useQueryState } from "nuqs-svelte";
    import ColumnHead from "./column-head.svelte";
    import PasswordDialog from "./password-dialog.svelte";
    import SettingsSection from "./settings-section.svelte";

    const dialog = useQueryState("dialog", parseAsString);

    // Beside the device and when it signed in, a phone has no room for the address.
    const wide = "@max-xl:hidden";

    const sessionsQuery = createQuery(() => ({
        queryKey: ["sessions"],
        queryFn: async () => {
            const [list, current] = await Promise.all([
                authClient.listSessions(),
                authClient.getSession(),
            ]);

            if (list.error)
                throw new Error(
                    list.error.message ?? "Unable to load sessions.",
                );

            const currentId = current.data?.session.id;

            // This device first, then the newest sign-ins.
            return list.data
                .map((session) => ({
                    ...session,
                    current: session.id === currentId,
                }))
                .sort(
                    (a, b) =>
                        Number(b.current) - Number(a.current) ||
                        new Date(b.createdAt).getTime() -
                            new Date(a.createdAt).getTime(),
                );
        },
    }));

    let pendingToken = $state("");

    let actionError = $state("");

    const error = $derived(
        sessionsQuery.error?.message ?? actionError,
    );

    const others = $derived(
        sessionsQuery.data?.filter((session) => !session.current)
            .length ?? 0,
    );

    async function revoke(token: string | null) {
        if (pendingToken) return;
        pendingToken = token ?? "others";
        actionError = "";

        try {
            const result = token
                ? await authClient.revokeSession({ token })
                : await authClient.revokeOtherSessions();

            if (result.error) {
                actionError =
                    result.error.message ?? "Unable to sign out.";

                return;
            }

            await sessionsQuery.refetch();
        } finally {
            pendingToken = "";
        }
    }
</script>

<SettingsSection
    title="Sessions"
    count={sessionsQuery.data?.length}
    {error}
    loading={sessionsQuery.isPending}
>
    {#snippet actions()}
        <Button
            size="sm"
            variant="outline"
            onclick={() => void dialog.set("change-password")}
        >
            Change password
        </Button>
        {#if others > 0}
            <Button
                size="sm"
                variant="outline"
                loading={pendingToken === "others"}
                disabled={Boolean(pendingToken)}
                onclick={() => revoke(null)}
            >
                Sign out the others
            </Button>
        {/if}
    {/snippet}
    {#if sessionsQuery.data}
        <Table variant="card">
            <TableHeader>
                <TableRow>
                    <ColumnHead icon={Monitor} label="Device" />
                    <ColumnHead
                        icon={Globe}
                        label="IP address"
                        class={wide}
                    />
                    <ColumnHead icon={Clock} label="Signed in" />
                    <TableHead class="w-10">
                        <span class="sr-only">Actions</span>
                    </TableHead>
                </TableRow>
            </TableHeader>
            <TableBody>
                {#each sessionsQuery.data as session (session.id)}
                    <TableRow>
                        <TableCell
                            class="font-medium"
                            title={session.userAgent}
                        >
                            {describeUserAgent(session.userAgent)}
                        </TableCell>
                        <TableCell
                            class="font-mono text-[13px] text-muted-foreground {wide}"
                        >
                            {session.ipAddress || "Unknown"}
                        </TableCell>
                        <TableCell
                            class="text-muted-foreground"
                            title={new Date(
                                session.createdAt,
                            ).toLocaleString()}
                        >
                            {ago(session.createdAt, Date.now())}
                        </TableCell>
                        <TableCell class="text-end">
                            {#if session.current}
                                <Badge variant="secondary">
                                    This device
                                </Badge>
                            {:else}
                                <Button
                                    variant="outline"
                                    size="xs"
                                    loading={pendingToken ===
                                        session.token}
                                    disabled={Boolean(pendingToken)}
                                    onclick={() =>
                                        revoke(session.token)}
                                >
                                    Sign out
                                </Button>
                            {/if}
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
    {/if}
</SettingsSection>

{#if dialog.current === "change-password"}
    <PasswordDialog
        onclose={() => void dialog.set(null)}
        onchanged={() => void sessionsQuery.refetch()}
    />
{/if}
