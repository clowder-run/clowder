<script lang="ts">
    import { page } from "$app/state";
    import { authClient } from "$lib/api/auth-client";
    import PersonAvatar from "$lib/components/shared/person-avatar.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import { Field } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import {
        Table,
        TableBody,
        TableCell,
        TableHead,
        TableHeader,
        TableRow,
    } from "$lib/components/ui/table";
    import { toastManager } from "$lib/components/ui/toast";
    import { formatDate } from "$lib/format";
    import Calendar from "$lib/lunicons/CalendarBlankIcon.svelte";
    import Ellipsis from "$lib/lunicons/MoreHorizontalIcon.svelte";
    import Link from "$lib/lunicons/LinkIcon.svelte";
    import Mail from "$lib/lunicons/MailIcon.svelte";
    import Plus from "$lib/lunicons/PlusIcon.svelte";
    import Shield from "$lib/lunicons/ShieldIcon.svelte";
    import User from "$lib/lunicons/UserIcon.svelte";
    import UserMinus from "$lib/lunicons/UserMinusIcon.svelte";
    import X from "$lib/lunicons/XIcon.svelte";
    import { createQuery } from "@tanstack/svelte-query";
    import {
        Dialog,
        DialogContent,
        DialogDescription,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import type { Snippet } from "svelte";
    import ColumnHead from "./column-head.svelte";
    import ConfirmDialog from "./confirm-dialog.svelte";
    import SettingsSection from "./settings-section.svelte";

    let {
        organizationId,
        currentUserEmail,
        canManage,
    }: {
        organizationId: string;
        currentUserEmail: string;
        canManage: boolean;
    } = $props();

    const roles = [
        { value: "member", label: "Member" },
        { value: "admin", label: "Admin" },
    ];

    const membersQuery = createQuery(() => ({
        queryKey: ["organization-members", organizationId],
        queryFn: async () => {
            const result = await authClient.organization.listMembers({
                query: { organizationId },
            });

            if (result.error)
                throw new Error(
                    result.error.message ?? "Unable to load members.",
                );

            return result.data.members;
        },
    }));

    const invitationsQuery = createQuery(() => ({
        queryKey: ["organization-invitations", organizationId],
        queryFn: async () => {
            const result =
                await authClient.organization.listInvitations({
                    query: { organizationId },
                });

            if (result.error)
                throw new Error(
                    result.error.message ??
                        "Unable to load invitations.",
                );

            return result.data.filter(
                (invitation) => invitation.status === "pending",
            );
        },
        enabled: canManage,
    }));

    // Read together: a query only reports changes to what was read from it before, so invitations read once the
    // members are in would miss their own arrival.
    const people = $derived({
        members: membersQuery.data,
        invitations: invitationsQuery.data,
    });

    // Who it is and what they may do stays on a phone; the rest needs room.
    const wide = "@max-xl:hidden";

    let inviteOpen = $state(false);

    let email = $state("");

    let role = $state("member");

    let inviting = $state(false);

    let inviteError = $state("");

    let inviteId = $state("");

    let actionError = $state("");

    let copiedId = $state("");

    let removeTarget = $state<{ id: string; name: string } | null>(
        null,
    );

    let removeOpen = $state(false);

    let removing = $state(false);

    let removeError = $state("");

    const error = $derived(
        membersQuery.error?.message ??
            invitationsQuery.error?.message ??
            actionError,
    );

    function openInvite() {
        email = "";
        role = "member";
        inviteId = "";
        inviteError = "";
        inviteOpen = true;
    }

    async function invite(event: SubmitEvent) {
        event.preventDefault();

        if (inviting) return;
        inviting = true;
        inviteError = "";

        try {
            const result = await authClient.organization.inviteMember(
                {
                    email: email.trim(),
                    role: role === "admin" ? "admin" : "member",
                    organizationId,
                },
            );

            if (result.error) {
                inviteError =
                    result.error.message ??
                    "Unable to invite that person.";

                return;
            }

            inviteId = result.data.id;
            await invitationsQuery.refetch();
        } finally {
            inviting = false;
        }
    }

    async function copyLink(invitationId: string) {
        await navigator.clipboard.writeText(
            `${page.url.origin}/invite/${invitationId}`,
        );
        copiedId = invitationId;
    }

    async function cancelInvitation(invitationId: string) {
        actionError = "";

        const result = await authClient.organization.cancelInvitation(
            {
                invitationId,
            },
        );

        if (result.error)
            actionError =
                result.error.message ??
                "Unable to cancel the invitation.";
        else await invitationsQuery.refetch();
    }

    function askRemove(member: {
        id: string;
        user: { name: string };
    }) {
        removeTarget = { id: member.id, name: member.user.name };
        removeError = "";
        removeOpen = true;
    }

    async function remove() {
        if (!removeTarget || removing) return;
        removing = true;
        removeError = "";

        try {
            const result = await authClient.organization.removeMember(
                {
                    memberIdOrEmail: removeTarget.id,
                    organizationId,
                },
            );

            if (result.error) {
                removeError =
                    result.error.message ??
                    "Unable to remove the member.";

                return;
            }

            removeOpen = false;
            await membersQuery.refetch();
        } finally {
            removing = false;
        }
    }
</script>

{#snippet menu(label: string, items: Snippet)}
    <Menu>
        <MenuTrigger
            class={[
                buttonVariants({ variant: "ghost", size: "icon-sm" }),
                "text-muted-foreground",
            ]}
            aria-label={label}
        >
            <Ellipsis aria-hidden="true" />
        </MenuTrigger>
        <MenuPopup align="end">{@render items()}</MenuPopup>
    </Menu>
{/snippet}

<SettingsSection
    title="Members"
    count={people.members?.length}
    {error}
    loading={membersQuery.isPending}
>
    {#snippet actions()}
        {#if canManage}
            <Button size="sm" onclick={openInvite}>
                <Plus aria-hidden="true" />
                Invite member
            </Button>
        {/if}
    {/snippet}
    {#if people.members}
        <Table variant="card">
            <TableHeader>
                <TableRow>
                    <ColumnHead icon={User} label="Member" />
                    <ColumnHead icon={Shield} label="Role" />
                    <ColumnHead
                        icon={Calendar}
                        label="Joined"
                        class={wide}
                    />
                    {#if canManage}
                        <TableHead class="w-10">
                            <span class="sr-only">Actions</span>
                        </TableHead>
                    {/if}
                </TableRow>
            </TableHeader>
            <TableBody>
                {#each people.members as member (member.id)}
                    {@const you =
                        member.user.email === currentUserEmail}
                    {#snippet items()}
                        <MenuItem
                            variant="destructive"
                            onclick={() => askRemove(member)}
                        >
                            <UserMinus aria-hidden="true" />
                            Remove member
                        </MenuItem>
                    {/snippet}
                    <TableRow>
                        <TableCell class="min-w-40 whitespace-normal">
                            <span class="flex items-center gap-3">
                                <PersonAvatar
                                    name={member.user.name}
                                    image={member.user.image}
                                />
                                <span class="min-w-0">
                                    <span
                                        class="line-clamp-1 leading-5 font-medium wrap-anywhere"
                                        title={member.user.name}
                                    >
                                        {member.user.name}
                                        {#if you}
                                            <span
                                                class="font-normal text-muted-foreground"
                                            >
                                                (you)
                                            </span>
                                        {/if}
                                    </span>
                                    <span
                                        class="line-clamp-1 text-xs leading-4 wrap-anywhere text-muted-foreground"
                                        title={member.user.email}
                                    >
                                        {member.user.email}
                                    </span>
                                </span>
                            </span>
                        </TableCell>
                        <TableCell>
                            <Badge
                                variant="secondary"
                                class="capitalize"
                            >
                                {member.role}
                            </Badge>
                        </TableCell>
                        <TableCell
                            class="text-muted-foreground tabular-nums {wide}"
                        >
                            {formatDate(member.createdAt)}
                        </TableCell>
                        {#if canManage}
                            <TableCell class="text-end">
                                {#if !you}
                                    {@render menu(
                                        `Actions for ${member.user.name}`,
                                        items,
                                    )}
                                {/if}
                            </TableCell>
                        {/if}
                    </TableRow>
                {/each}
                {#each people.invitations ?? [] as invitation (invitation.id)}
                    {@const until = `until ${formatDate(invitation.expiresAt)}`}
                    {#snippet items()}
                        <MenuItem
                            onclick={async () => {
                                await copyLink(invitation.id);
                                toastManager.add({
                                    type: "success",
                                    title: "Invite link copied",
                                });
                            }}
                        >
                            <Link aria-hidden="true" />
                            Copy invite link
                        </MenuItem>
                        <MenuItem
                            variant="destructive"
                            onclick={() =>
                                cancelInvitation(invitation.id)}
                        >
                            <X aria-hidden="true" />
                            Cancel invitation
                        </MenuItem>
                    {/snippet}
                    <TableRow>
                        <TableCell class="min-w-40 whitespace-normal">
                            <span class="flex items-center gap-3">
                                <span
                                    class="flex size-8 shrink-0 items-center justify-center rounded-full border border-dashed text-muted-foreground"
                                >
                                    <Mail
                                        class="size-4"
                                        aria-hidden="true"
                                    />
                                </span>
                                <span class="min-w-0">
                                    <span
                                        class="line-clamp-1 leading-5 font-medium wrap-anywhere"
                                        title={invitation.email}
                                    >
                                        {invitation.email}
                                    </span>
                                    <span
                                        class="block text-xs leading-4 text-muted-foreground @xl:hidden"
                                    >
                                        Invited {until}
                                    </span>
                                </span>
                            </span>
                        </TableCell>
                        <TableCell>
                            <Badge
                                variant="secondary"
                                class="capitalize"
                            >
                                {invitation.role}
                            </Badge>
                        </TableCell>
                        <TableCell class={wide}>
                            <Badge variant="warning">Invited</Badge>
                            <span
                                class="ms-1 text-xs text-muted-foreground tabular-nums"
                            >
                                {until}
                            </span>
                        </TableCell>
                        <TableCell class="text-end">
                            {@render menu(
                                `Actions for invitation to ${invitation.email}`,
                                items,
                            )}
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
    {/if}
</SettingsSection>

<Dialog bind:open={inviteOpen}>
    <DialogContent>
        <DialogHeader>
            <DialogTitle>
                {inviteId ? "Invite created" : "Invite member"}
            </DialogTitle>
            <DialogDescription>
                {inviteId
                    ? "Share this link with them. They need to sign in with the invited email."
                    : "You'll get an invite link to share. They need to sign in with the invited email."}
            </DialogDescription>
        </DialogHeader>
        {#if inviteId}
            <DialogPanel>
                <code class="block break-all select-all">
                    {page.url.origin}/invite/{inviteId}
                </code>
            </DialogPanel>
            <DialogFooter>
                <Button
                    variant="outline"
                    onclick={() => copyLink(inviteId)}
                >
                    {copiedId === inviteId ? "Copied" : "Copy link"}
                </Button>
                <Button onclick={() => (inviteOpen = false)}>
                    Done
                </Button>
            </DialogFooter>
        {:else}
            <form
                class="contents"
                onsubmit={invite}
                aria-busy={inviting}
            >
                <DialogPanel class="space-y-4">
                    <Field>
                        <Label for="invite-email">Email</Label>
                        <Input
                            id="invite-email"
                            type="email"
                            bind:value={email}
                            required
                            placeholder="teammate@example.com"
                            disabled={inviting}
                        />
                    </Field>
                    <Field>
                        <Label for="invite-role">Role</Label>
                        <Select
                            bind:value={role}
                            items={roles}
                            disabled={inviting}
                        >
                            <SelectTrigger
                                id="invite-role"
                                aria-label="Role"
                            >
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {#each roles as item (item.value)}
                                    <SelectItem
                                        value={item.value}
                                        label={item.label}
                                    >
                                        {item.label}
                                    </SelectItem>
                                {/each}
                            </SelectContent>
                        </Select>
                    </Field>
                    {#if inviteError}
                        <Alert variant="error">
                            <AlertDescription>
                                {inviteError}
                            </AlertDescription>
                        </Alert>
                    {/if}
                </DialogPanel>
                <DialogFooter>
                    <Button
                        type="button"
                        variant="outline"
                        disabled={inviting}
                        onclick={() => (inviteOpen = false)}
                    >
                        Cancel
                    </Button>
                    <Button type="submit" loading={inviting}>
                        Create invite
                    </Button>
                </DialogFooter>
            </form>
        {/if}
    </DialogContent>
</Dialog>

<ConfirmDialog
    bind:open={removeOpen}
    title="Remove {removeTarget?.name ?? 'this member'}?"
    description="They lose access to this organization. Its API keys keep working, including any they created."
    confirmLabel="Remove member"
    pending={removing}
    error={removeError}
    onconfirm={remove}
/>
