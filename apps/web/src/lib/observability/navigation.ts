import { metricNames, type MachineMetricName } from "@clowder/api/observability";

export const observabilityViews = [
    { id: "overview", title: "Overview", href: "/observability" },
    { id: "machines", title: "Machines", href: "/observability/machines" },
    { id: "dns", title: "DNS", href: "/observability/dns" },
    { id: "http", title: "HTTP traffic", href: "/observability/http" },
    { id: "services", title: "Services", href: "/observability/services" },
    { id: "logs", title: "Logs", href: "/observability/logs" },
    { id: "health", title: "Collection health", href: "/observability/health" },
] as const;

export type ObservabilityView = (typeof observabilityViews)[number]["id"];

export function observabilityView(pathname: string) {
    return observabilityViews.find((view) => view.href === pathname.replace(/\/$/, ""));
}

/** Keep the monitoring scope, not unrelated page/dialog state, when switching views. */
export function observabilityHref(href: string, url: URL) {
    const params = new URLSearchParams();

    if (observabilityView(url.pathname)) {
        for (const key of ["clusters", "machine", "range", "from", "to", "paused", "q"]) {
            const value = url.searchParams.get(key);

            if (value !== null) params.set(key, value);
        }
    }

    const search = params.toString();

    return search ? `${href}?${search}` : href;
}

/** What the overview's gauges, top lists and pressure cards draw. */
const overviewMetrics = [
    "cpu",
    "cores",
    "memory",
    "memoryTotal",
    "diskRead",
    "diskWrite",
    "networkIn",
    "networkOut",
    "cpuPressure",
    "ioPressure",
    "memoryPressure",
    "load",
] as const satisfies readonly MachineMetricName[];

// Only the overview draws pressure and load.
const overviewOnly = new Set<MachineMetricName>([
    "cpuPressure",
    "ioPressure",
    "memoryPressure",
    "load",
]);

/** Request only the metrics rendered by the current view. */
export function observabilityMetrics(view: ObservabilityView): readonly MachineMetricName[] {
    switch (view) {
        case "dns":
            return ["dnsQueries", "dnsErrors", "dnsAvailability"];
        case "health":
            return ["dnsAvailability"];
        // HTTP traffic and logs have their own pages with resource-scoped queries.
        case "http":
        case "logs":
            return [];
        case "services":
            // Machine capacity is what the services table's bars measure unlimited containers against.
            return [
                ...metricNames.filter((name) => name.startsWith("service")),
                "cores",
                "memoryTotal",
            ];
        case "overview":
            return overviewMetrics;
        case "machines":
            return metricNames.filter(
                (name) => !name.startsWith("service") && !overviewOnly.has(name),
            );
    }
}
