<!-- The namespaces a Kubernetes cluster is limited to, as text. -->
<script lang="ts">
    import {
        Field,
        FieldDescription,
        FieldError,
    } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import {
        MAX_NAMESPACES,
        parseNamespaces,
    } from "$lib/kubernetes-connect";

    let {
        value = $bindable(),
        hint,
        disabled = false,
    }: {
        value: string;
        hint: string;
        disabled?: boolean;
    } = $props();

    const id = $props.id();

    const { names, invalid } = $derived(parseNamespaces(value));

    const tooMany = $derived(names.length > MAX_NAMESPACES);
</script>

<Field invalid={invalid.length > 0 || tooMany}>
    <Label for={id} required>Namespaces</Label>
    <Input
        {id}
        bind:value
        placeholder="app-prod, app-staging"
        required
        {disabled}
        autocomplete="off"
        autocapitalize="none"
        spellcheck={false}
        aria-describedby="{id}-hint"
    />
    {#if invalid.length > 0}
        <FieldError id="{id}-hint">
            Not a usable namespace: {invalid.join(", ")}. Use
            lowercase letters, digits and dashes; kube- and clowder-
            are reserved.
        </FieldError>
    {:else if tooMany}
        <FieldError id="{id}-hint">
            A cluster can have up to {MAX_NAMESPACES} namespaces.
        </FieldError>
    {:else}
        <FieldDescription id="{id}-hint">{hint}</FieldDescription>
    {/if}
</Field>
