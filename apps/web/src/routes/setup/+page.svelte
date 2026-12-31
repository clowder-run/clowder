<script lang="ts">
    import { authClient } from "$lib/api/auth-client";
    import { orpc } from "$lib/api/orpc";
    import AuthForm from "$lib/components/auth/auth-form.svelte";
    import AuthShell from "$lib/components/auth/auth-shell.svelte";
    import ClusterSourcePicker, {
        type ClusterSource,
    } from "$lib/components/clusters/cluster-source-picker.svelte";
    import ConnectionField from "$lib/components/clusters/connection-field.svelte";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import { Label } from "$lib/components/ui/label";
    import LazyView from "$lib/components/shared/lazy-view.svelte";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { Switch } from "$lib/components/ui/switch";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import {
        parseAsString,
        parseAsStringLiteral,
        useQueryState,
    } from "nuqs-svelte";

    let { data } = $props();

    const urlOptions = {
        history: "replace",
        shallow: true,
        scroll: false,
    } as const;

    // The cluster step is optional, so its progress lives in the URL rather than the database.
    const clusterStep = useQueryState(
        "step",
        parseAsStringLiteral(["cluster", "done"])
            .withDefault("cluster")
            .withOptions(urlOptions),
    );

    const clusterId = useQueryState(
        "cluster",
        parseAsString.withOptions(urlOptions),
    );

    const kind = useQueryState(
        "kind",
        parseAsStringLiteral([
            "server",
            "uncloud",
            "kubernetes",
        ]).withOptions(urlOptions),
    );

    // Older saved URLs with `?cluster=<id>` omitted `kind` when "uncloud" was the default;
    // keep them on the monitoring path while new visits default to "server".
    const selectedKind = $derived(
        kind.current ?? (clusterId.current ? "uncloud" : "server"),
    );

    const dialog = useQueryState(
        "dialog",
        parseAsString.withOptions(urlOptions),
    );

    const deploymentId = useQueryState(
        "deployment",
        parseAsString.withOptions(urlOptions),
    );

    const provisionQuery = createQuery(() =>
        orpc.cluster.getProvisioning.queryOptions({
            input: { clusterId: clusterId.current ?? "" },
            enabled:
                data.step === "cluster" &&
                clusterStep.current !== "done" &&
                selectedKind === "server" &&
                Boolean(clusterId.current),
            retry: false,
        }),
    );

    const provision = $derived(provisionQuery.data);

    const provisionCommand = $derived(
        provision?.setup
            ? `mkdir -p ~/.ssh && echo '${provision.setup.publicKey}' >> ~/.ssh/authorized_keys`
            : "",
    );

    const startProvisionMutation = createMutation(() =>
        orpc.cluster.startProvisioning.mutationOptions({
            onSuccess: ({ deploymentId: id }) => {
                void dialog.set(null);
                void deploymentId.set(id);
                void clusterStep.set("done");
            },
        }),
    );

    function startProvision(reset = false) {
        if (!provision || startProvisionMutation.isPending) return;

        // A half-created cluster is only reset after an explicit confirmation.
        if (provision.setup?.initState === "partial" && !reset) {
            void dialog.set("reset-provision");

            return;
        }

        startProvisionMutation.mutate({
            clusterId: provision.id,
            reset,
        });
    }

    const startProvisionError = $derived(
        startProvisionMutation.error
            ? startProvisionMutation.error.message ||
                  "Unable to start the setup."
            : "",
    );

    // Only the instance admin creates the account; everyone else starts at the organization.
    const eyebrow = $derived(
        data.isAdmin
            ? `Step ${{ account: 1, organization: 2, cluster: 3 }[data.step]} of 3`
            : `Step ${{ account: 1, organization: 1, cluster: 2 }[data.step]} of 2`,
    );

    let signupsEnabled = $state(false);

    let pending = $state(false);

    let ready = $state(false);

    let canSubmit = $state(false);

    async function organizationCreated() {
        // Sign-ups are closed by default; only record a change. If this fails the done step
        // shows the saved value, and /admin can change it later.
        if (data.isAdmin && signupsEnabled) {
            const body = new FormData();
            body.set("signupsEnabled", "true");
            await fetch("/setup?/signups", {
                method: "POST",
                body,
                headers: { accept: "application/json" },
            }).catch(() => undefined);
        }

        // A full navigation picks up the new organization in the session.
        window.location.assign("/setup?step=cluster");
    }

    async function signOut() {
        await authClient.signOut();
        window.location.assign("/login");
    }

    function skip() {
        void clusterStep.set("done");
    }
</script>

<svelte:head>
    <title>Set up Clowder / Clowder</title>
</svelte:head>

{#if data.step === "account"}
    <AuthForm mode="setup" {eyebrow} />
{:else if data.step === "organization"}
    <AuthShell
        title="Create your organization"
        description="Projects, clusters and members all belong to an organization."
        {eyebrow}
    >
        <LazyView
            load={() =>
                import("$lib/components/organization/create-organization-form.svelte")}
        >
            {#snippet children(CreateOrganizationForm)}
                <CreateOrganizationForm
                    formId="setup-organization-form"
                    bind:pending
                    oncreated={organizationCreated}
                />
            {/snippet}
        </LazyView>
        {#if data.isAdmin}
            <div class="flex items-center justify-between gap-4">
                <div class="space-y-1">
                    <Label for="signups-enabled">
                        Allow user signups
                    </Label>
                    <p
                        id="signups-description"
                        class="text-sm text-muted-foreground"
                    >
                        Off means people join only through an
                        invitation. You can change this later in
                        instance settings.
                    </p>
                </div>
                <Switch
                    id="signups-enabled"
                    bind:checked={signupsEnabled}
                    disabled={pending}
                    aria-describedby="signups-description"
                />
            </div>
        {/if}
        <Button
            type="submit"
            form="setup-organization-form"
            class="mt-3 w-full"
            size="sm"
            loading={pending}
        >
            Create organization
        </Button>
        {#snippet footer()}
            {#if !data.isAdmin}
                <p class="text-center text-sm text-muted-foreground">
                    Waiting for an invitation instead?
                    <button
                        type="button"
                        class="ml-1 underline underline-offset-4 hover:text-primary"
                        onclick={signOut}
                    >
                        Sign out
                    </button>
                </p>
            {/if}
        {/snippet}
    </AuthShell>
{:else if clusterStep.current === "done"}
    <AuthShell
        title="You're all set"
        description={deploymentId.current
            ? selectedKind === "server"
                ? "Your server is being set up. You can follow its progress from the deployment page."
                : "Monitoring is deploying to your cluster. You can follow it from the deployment page."
            : clusterId.current
              ? selectedKind === "server"
                  ? "Your server is saved. Authorize its SSH key and start setup any time from the Clusters page."
                  : "Your cluster is connected. Set up monitoring now or any time from its page."
              : "Your workspace is ready. Connect a cluster any time from the Clusters page."}
    >
        {#if data.isAdmin}
            <p class="text-sm text-muted-foreground">
                Public sign-ups are {data.signupsEnabled
                    ? "open"
                    : "closed"}. Change it in
                <a
                    href="/admin"
                    class="underline underline-offset-4 hover:text-primary"
                >
                    instance settings.
                </a>
            </p>
        {/if}
        <div class="flex flex-col gap-2">
            <Button href="/" class="w-full" size="sm">
                Go to dashboard
            </Button>
            {#if clusterId.current && !deploymentId.current && selectedKind !== "server"}
                <Button
                    href="/clusters/{clusterId.current}?dialog={selectedKind ===
                    'kubernetes'
                        ? 'install-monitoring'
                        : 'initialize'}"
                    variant="outline"
                    class="w-full"
                    size="sm"
                >
                    Set up monitoring
                </Button>
            {/if}
            {#if deploymentId.current}
                <Button
                    href="/deployments/{deploymentId.current}"
                    variant="outline"
                    class="w-full"
                    size="sm"
                >
                    {selectedKind === "server"
                        ? "View setup deployment"
                        : "View monitoring deployment"}
                </Button>
            {/if}
        </div>
    </AuthShell>
{:else if !clusterId.current}
    <AuthShell
        title="Add a cluster"
        description={selectedKind === "server"
            ? "Set up a new Uncloud cluster on a Linux server over SSH. You can also do this later."
            : selectedKind === "kubernetes"
              ? "Point Clowder at your cluster's API server with the token of the ServiceAccount below. You can also do this later."
              : "Point Clowder at the sidecar running on your Uncloud cluster. You can also do this later."}
        {eyebrow}
        wide
    >
        <ClusterSourcePicker
            disabled={pending}
            bind:value={
                (): ClusterSource =>
                    selectedKind === "uncloud"
                        ? "connect"
                        : selectedKind,
                (next: ClusterSource) => {
                    void kind.set(
                        next === "connect" ? "uncloud" : next,
                    );
                }
            }
        />
        {#if selectedKind === "server"}
            <LazyView
                load={() =>
                    import("$lib/components/clusters/provision-cluster-form.svelte")}
            >
                {#snippet children(ProvisionClusterForm)}
                    <ProvisionClusterForm
                        formId="setup-cluster-form"
                        bind:pending
                        bind:canSubmit
                        oncreated={(id) => {
                            void kind.set("server");
                            void clusterId.set(id);
                        }}
                    />
                {/snippet}
            </LazyView>
        {:else if selectedKind === "kubernetes"}
            <!-- Monitoring on Kubernetes installs from the cluster's page, so connecting finishes setup. -->
            <LazyView
                load={() =>
                    import("$lib/components/clusters/create-kubernetes-cluster-form.svelte")}
            >
                {#snippet children(CreateKubernetesClusterForm)}
                    <CreateKubernetesClusterForm
                        formId="setup-cluster-form"
                        bind:pending
                        bind:canSubmit
                        oncreated={(id) => {
                            void clusterId.set(id);
                            void clusterStep.set("done");
                        }}
                    />
                {/snippet}
            </LazyView>
        {:else}
            <LazyView
                load={() =>
                    import("$lib/components/clusters/create-cluster-form.svelte")}
            >
                {#snippet children(CreateClusterForm)}
                    <CreateClusterForm
                        formId="setup-cluster-form"
                        bind:pending
                        bind:canSubmit
                        oncreated={(id) => void clusterId.set(id)}
                    />
                {/snippet}
            </LazyView>
        {/if}
        <div class="flex justify-end gap-2">
            <Button
                variant="outline"
                size="sm"
                disabled={pending}
                onclick={skip}
            >
                Skip for now
            </Button>
            <Button
                type="submit"
                form="setup-cluster-form"
                size="sm"
                loading={pending}
                disabled={!canSubmit}
            >
                {selectedKind === "server"
                    ? "Continue"
                    : "Connect cluster"}
            </Button>
        </div>
    </AuthShell>
{:else if selectedKind === "server"}
    <AuthShell
        title="Authorize SSH access"
        description={provision?.setup
            ? `${provision.setup.user}@${provision.setup.host}:${provision.setup.port}`
            : "Authorize this key on your server, then start setup."}
        {eyebrow}
        wide
    >
        {#if provisionQuery.isPending}
            <Skeleton
                loading
                count={2}
                gap={16}
                label="Loading setup"
            >
                <ConnectionField
                    label="Public key"
                    value="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA clowder"
                />
            </Skeleton>
        {:else if provisionQuery.isError}
            <Alert variant="error">
                <AlertDescription>
                    {provisionQuery.error.message ||
                        "Unable to load the setup."}
                </AlertDescription>
            </Alert>
        {:else if provision}
            {#if startProvisionError}
                <Alert variant="error">
                    <AlertDescription>
                        {startProvisionError}
                    </AlertDescription>
                </Alert>
            {/if}
            <p class="text-sm text-muted-foreground">
                Authorize this key for <span
                    class="font-mono text-foreground"
                >
                    {provision.setup?.user}
                </span>
                and then start the setup. Clowder installs Docker and Uncloud,
                creates the cluster, and deploys its sidecar.
            </p>
            <ConnectionField
                label="Public key"
                value={provision.setup?.publicKey ?? ""}
            />
            <ConnectionField
                label="Or run this on the server"
                value={provisionCommand}
            />
        {/if}
        <div class="flex justify-end gap-2">
            <Button
                variant="outline"
                size="sm"
                disabled={startProvisionMutation.isPending}
                onclick={skip}
            >
                Finish later
            </Button>
            {#if provision?.status === "pending"}
                <Button
                    size="sm"
                    loading={startProvisionMutation.isPending}
                    onclick={() => startProvision()}
                >
                    Start setup
                </Button>
            {:else if provision?.deploymentId}
                <Button
                    href="/deployments/{provision.deploymentId}"
                    size="sm"
                >
                    View setup deployment
                </Button>
            {:else if provision?.status === "ready"}
                <Button href="/clusters/{provision.id}" size="sm">
                    View cluster
                </Button>
            {/if}
        </div>
    </AuthShell>
    <ConfirmDialog
        bind:open={
            () => dialog.current === "reset-provision",
            (value) => {
                if (!value) void dialog.set(null);
            }
        }
        title="Reset the server?"
        description={`The last attempt created a cluster on ${provision?.setup?.host ?? "this server"} but didn't finish setting it up. Retrying resets Uncloud on the server and removes its containers.`}
        confirmLabel="Reset and retry"
        pending={startProvisionMutation.isPending}
        error={startProvisionError}
        onconfirm={() => startProvision(true)}
    />
{:else}
    {@const monitored = clusterId.current}
    <AuthShell
        title="Set up monitoring"
        description="Deploy the internal monitoring stack for metrics and logs. No public ports or ingress routes are created."
        {eyebrow}
        wide
    >
        <LazyView
            load={() =>
                import("$lib/components/clusters/initialize-cluster-form.svelte")}
        >
            {#snippet children(InitializeClusterForm)}
                <InitializeClusterForm
                    formId="setup-monitoring-form"
                    clusterId={monitored}
                    bind:pending
                    bind:ready
                    bind:canSubmit
                    oninitialized={(id) => {
                        void deploymentId.set(id);
                        void clusterStep.set("done");
                    }}
                />
            {/snippet}
        </LazyView>
        <div class="flex justify-end gap-2">
            <Button
                variant="outline"
                size="sm"
                disabled={pending}
                onclick={skip}
            >
                Skip for now
            </Button>
            {#if ready}
                <Button
                    type="submit"
                    form="setup-monitoring-form"
                    size="sm"
                    loading={pending}
                    disabled={!canSubmit}
                >
                    Initialize monitoring
                </Button>
            {/if}
        </div>
    </AuthShell>
{/if}
