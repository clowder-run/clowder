/** The DNS record that points `hostname` at `target`, an IP address or another hostname. */
export function dnsRecord(hostname: string, target: string) {
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(target)) return { type: "A", name: hostname, target };

    if (target.includes(":")) return { type: "AAAA", name: hostname, target };

    // A zone apex can't hold a CNAME; DNS hosts offer ALIAS or flattening there instead.
    // shortcut: counts labels, so an apex under a co.uk-style suffix shows CNAME; use a public suffix list if that matters.
    const labels = hostname.replace(/^\*\./u, "").split(".").length;

    return { type: labels > 2 ? "CNAME" : "ALIAS", name: hostname, target };
}

export type DnsRecord = ReturnType<typeof dnsRecord>;

/**
 * Whether a Gateway listener with `listener` as its hostname serves `hostname`, as the Gateway
 * API matches them: no listener hostname serves every one, `*.example.com` serves one or more
 * labels in front of example.com (not example.com itself), and anything else only itself.
 * Either side may be a wildcard; they match when some hostname fits both.
 */
export function listenerServes(listener: string | null, domain: string) {
    if (!listener) return true;

    // Hostnames are case-insensitive.
    const pattern = listener.toLowerCase();
    const hostname = domain.toLowerCase();

    if (pattern === hostname) return true;

    // `*.example.com` as `.example.com`, the suffix every hostname it covers ends with.
    const suffix = (name: string) => (name.startsWith("*.") ? name.slice(1) : null);

    const listenerSuffix = suffix(pattern);
    const hostnameSuffix = suffix(hostname);

    return (
        (listenerSuffix !== null && hostname.endsWith(listenerSuffix)) ||
        (hostnameSuffix !== null && pattern.endsWith(hostnameSuffix))
    );
}
