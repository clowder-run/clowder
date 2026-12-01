<script lang="ts">
    import ClusterStatStrip from "./cluster-stat-strip.svelte";
    import CircleAlert from "phosphor-svelte/lib/WarningCircleIcon";
    import GitBranch from "phosphor-svelte/lib/GitBranchIcon";
    import Network from "phosphor-svelte/lib/TreeStructureIcon";
    import Server from "phosphor-svelte/lib/HardDrivesIcon";

    let {
        machineCount,
        linkCount,
        issueCount,
        versions,
    }: {
        machineCount: number;
        linkCount: number;
        issueCount: number;
        versions: "aligned" | "drift" | "unknown";
    } = $props();

    const versionStat = {
        aligned: {
            value: "Aligned",
            hint: "Across cluster machines",
        },
        drift: {
            value: "Drift",
            hint: "Machines run different versions",
        },
        unknown: {
            value: "Unknown",
            hint: "Some machines did not report versions",
        },
    } as const;

    const stats = $derived([
        {
            label: "Machines",
            icon: Server,
            value: String(machineCount),
            hint: "Reported by the cluster",
        },
        {
            label: "Connections",
            icon: Network,
            value: String(linkCount),
            hint: "Measured machine links",
        },
        {
            label: "Issues",
            icon: CircleAlert,
            value: String(issueCount),
            hint: "Reported by diagnostics",
        },
        {
            label: "Versions",
            icon: GitBranch,
            value: versionStat[versions].value,
            hint: versionStat[versions].hint,
        },
    ]);
</script>

<ClusterStatStrip {stats} />
