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
