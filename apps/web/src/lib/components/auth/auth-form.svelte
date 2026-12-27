<script lang="ts">
    import { authClient } from "$lib/api/auth-client";
    import { page } from "$app/state";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        Field,
        FieldDescription,
    } from "$lib/components/ui/field";
    import {
        InputGroup,
        InputGroupAddon,
        InputGroupInput,
    } from "$lib/components/ui/input-group";
    import { Label } from "$lib/components/ui/label";
    import {
        invitationIdFrom,
        safeNextPath,
    } from "$lib/params/safe-next";
    import AtSign from "$lib/lunicons/AtSignIcon.svelte";
    import Lock from "$lib/lunicons/LockIcon.svelte";
    import User from "$lib/lunicons/UserIcon.svelte";
    import { useQueryState } from "nuqs-svelte";
    import { onMount } from "svelte";
    import AuthShell from "./auth-shell.svelte";

    // "setup" is the first account of a fresh install; it becomes the instance admin.
    let {
        mode = "login",
        eyebrow,
    }: { mode?: "login" | "signup" | "setup"; eyebrow?: string } =
        $props();

    const signup = $derived(mode !== "login");

    const copy = $derived(
        {
            login: {
                title: "Welcome back",
                description: "Log into your Clowder workspace.",
                submit: "Log in",
            },
            signup: {
                title: "Create your account",
                description: "Get started with Clowder.",
                submit: "Create account",
            },
            setup: {
                title: "Set up Clowder",
                description:
                    "This account becomes the instance administrator.",
                submit: "Create admin account",
            },
        }[mode],
    );

    const next = $derived(
        mode === "setup"
            ? "/setup"
            : safeNextPath(
                  page.url.searchParams.get("next"),
                  page.url.origin,
              ),
    );

    let name = $state("");

    let email = $state("");

    let password = $state("");

    let ready = $state(false);

    let pending = $state(false);

    let error = $state("");

    // Set when single sign-on sends someone back after failing.
    const ssoError = useQueryState("error");

    type SsoProvider = {
        id: string;
        name: string;
        allowPasswordLogin: boolean;
    };

    let sso = $state<SsoProvider | null>(null);

    // Instance admins keep their password on SSO-only domains; the server refuses everyone else.
    let usePassword = $state(false);

    // The email whose sign-in options were looked up; editing it asks again.
    let checkedEmail = $state<string | null>(null);

    const emailFirst = $derived(
        mode === "login" &&
            page.data.ssoEnabled === true &&
            checkedEmail !== email.trim().toLowerCase(),
    );

    const showPassword = $derived(
        !emailFirst &&
            (sso === null || sso.allowPasswordLogin || usePassword),
    );

    const ssoErrorMessage = $derived(
        ssoError.current === "account_not_linked"
            ? "This email already has an account that isn't linked to single sign-on. Ask an instance admin to turn on account linking for this provider."
            : "Single sign-on didn't finish. Try again or contact your administrator.",
    );

    onMount(() => {
        ready = true;
    });

    async function signInWithSso(provider: SsoProvider) {
        pending = true;
        error = "";

        const result = await authClient.signIn.social({
            provider: provider.id,
            callbackURL: next,
            errorCallbackURL: `/login?next=${encodeURIComponent(next)}`,
            loginHint: email.trim(),
        });

        // On success the browser is already leaving for the identity provider.
        if (result.error) {
            error =
                result.error.message ??
                `Unable to continue with ${provider.name}.`;
            pending = false;
        }
    }

    async function lookUpSso() {
        const result = await authClient.$fetch<{
            provider: SsoProvider | null;
        }>("/oidc/lookup", {
            method: "POST",
            body: { email: email.trim() },
        });

        if (result.error) {
            error =
                result.error.message ??
                "Unable to continue. Please try again.";

            return;
        }

        sso = result.data.provider;
        usePassword = false;
        checkedEmail = email.trim().toLowerCase();
    }

    async function submit(event: SubmitEvent) {
        event.preventDefault();

        if (pending) return;

        ssoError.set(null);

        // Enter on the SSO-only step means "continue with the provider", not an empty password.
        if (sso && !emailFirst && !showPassword)
            return signInWithSso(sso);

        pending = true;
        error = "";

        try {
            if (emailFirst) {
                await lookUpSso();

                return;
            }

            const credentials = { email: email.trim(), password };

            // A variable, because the client's types don't know `invitationId`. The server
            // requires it while public sign-ups are closed, and never stores it.
            const account = {
                ...credentials,
                name: name.trim(),
                invitationId: invitationIdFrom(next),
            };

            const result = signup
                ? await authClient.signUp.email(account)
                : await authClient.signIn.email(credentials);

            if (result.error) {
                error =
                    result.error.message ??
                    "Unable to continue. Please try again.";

                return;
            }

            // A full navigation also clears data cached for a previous account.
            window.location.assign(next);
        } catch {
            error =
                "We couldn't connect. Check your connection and try again.";
        } finally {
            pending = false;
        }
    }
</script>

<svelte:head>
    <title>{copy.title} / Clowder</title>
    <meta
        name="description"
        content="Your infrastructure, together. Access your Clowder organization."
    />
</svelte:head>

<AuthShell
    title={copy.title}
    description={copy.description}
    {eyebrow}
>
    {#if mode === "signup" && !page.data.signupsEnabled}
        <Alert>
            <AlertDescription>
                User signups are currently disabled. Contact your
                instance administrator.
            </AlertDescription>
        </Alert>
    {:else}
        <form
            method="POST"
            onsubmit={submit}
            class="flex flex-col gap-2"
            aria-busy={pending}
        >
            {#if signup}
                <Field>
                    <Label for="name" class="sr-only">
                        Full name
                    </Label>
                    <InputGroup class="backdrop-blur-md">
                        <InputGroupInput
                            id="name"
                            name="name"
                            autocomplete="name"
                            placeholder="Full name"
                            bind:value={name}
                            required
                            maxlength={100}
                            pattern=".*\S.*"
                            disabled={!ready || pending}
                        />
                        <InputGroupAddon align="inline-start">
                            <User aria-hidden="true" />
                        </InputGroupAddon>
                    </InputGroup>
                </Field>
            {/if}
            <Field>
                <Label for="email" class="sr-only">Email</Label>
                <InputGroup class="backdrop-blur-md">
                    <InputGroupInput
                        id="email"
                        name="email"
                        type="email"
                        autocomplete="email"
                        placeholder="your.email@example.com"
                        bind:value={email}
                        required
                        disabled={!ready || pending}
                    />
                    <InputGroupAddon align="inline-start">
                        <AtSign aria-hidden="true" />
                    </InputGroupAddon>
                </InputGroup>
            </Field>
            {#if showPassword}<Field>
                    <Label for="password" class="sr-only">
                        Password
                    </Label>
                    <InputGroup class="backdrop-blur-md">
                        <InputGroupInput
                            id="password"
                            name="password"
                            type="password"
                            placeholder="Password"
                            autocomplete={signup
                                ? "new-password"
                                : "current-password"}
                            bind:value={password}
                            required
                            minlength={signup ? 8 : undefined}
                            maxlength={128}
                            disabled={!ready || pending}
                            aria-describedby={signup
                                ? "password-hint"
                                : undefined}
                        />
                        <InputGroupAddon align="inline-start">
                            <Lock aria-hidden="true" />
                        </InputGroupAddon>
                    </InputGroup>
                    {#if signup}<FieldDescription id="password-hint">
                            Use at least 8 characters.
                        </FieldDescription>{/if}
                </Field>{/if}
            {#if error || ssoError.current}
                <Alert variant="error">
                    <AlertDescription>
                        {error || ssoErrorMessage}
                    </AlertDescription>
                </Alert>
            {/if}
            {#if emailFirst || showPassword}
                <Button
                    type="submit"
                    disabled={!ready}
                    class="mt-3 w-full"
                    size="sm"
                    loading={pending}
                >
                    {emailFirst ? "Continue" : copy.submit}
                </Button>
            {/if}
            {#if sso && !emailFirst}
                {@const provider = sso}
                <Button
                    type="button"
                    variant={showPassword ? "outline" : "default"}
                    disabled={!ready || pending}
                    class={showPassword ? "w-full" : "mt-3 w-full"}
                    size="sm"
                    onclick={() => signInWithSso(provider)}
                >
                    Continue with {provider.name}
                </Button>
                {#if !showPassword}
                    <Button
                        type="button"
                        variant="ghost"
                        disabled={!ready || pending}
                        class="w-full"
                        size="sm"
                        onclick={() => (usePassword = true)}
                    >
                        Use password instead
                    </Button>
                {/if}
            {/if}
        </form>
    {/if}
    {#snippet footer()}
        {#if mode === "signup" || (mode === "login" && page.data.signupsEnabled)}
            <p class="text-center text-sm text-muted-foreground">
                {signup
                    ? "Already have an account?"
                    : "New to Clowder?"}
                <a
                    class="ml-1 underline underline-offset-4 hover:text-primary"
                    href="{signup ? '/login' : '/signup'}{next === '/'
                        ? ''
                        : `?next=${encodeURIComponent(next)}`}"
                >
                    {signup ? "Log in" : "Create an account"}
                </a>
            </p>
        {/if}
    {/snippet}
</AuthShell>
