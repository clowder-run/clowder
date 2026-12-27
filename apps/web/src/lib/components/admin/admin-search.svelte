<script lang="ts">
    import {
        InputGroup,
        InputGroupAddon,
        InputGroupInput,
    } from "$lib/components/ui/input-group";
    import Search from "$lib/lunicons/SearchIcon.svelte";

    let {
        label,
        value = $bindable(),
    }: { label: string; value: string } = $props();
</script>

<InputGroup class="w-40 sm:w-64">
    <InputGroupInput
        type="search"
        placeholder={`${label}…`}
        aria-label={label}
        bind:value
    />
    <InputGroupAddon align="inline-start">
        <Search aria-hidden="true" />
    </InputGroupAddon>
</InputGroup>
