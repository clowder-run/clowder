/**
 * Browsers send cookies on cross-site WebSocket handshakes and CORS does not apply,
 * so only accept sockets opened by pages served from this host and scheme.
 */
export function checkSocketOrigin(headers: Headers, appUrl?: string): Response | undefined {
    const origin = headers.get("origin");
    const host = headers.get("host");

    if (!origin || !host) return new Response("Forbidden", { status: 403 });

    try {
        const parsed = new URL(origin);

        if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
            return new Response("Forbidden", { status: 403 });

        if (parsed.host !== host) return new Response("Forbidden", { status: 403 });

        const forwardedProto = headers
            .get("x-forwarded-proto")
            ?.split(",")[0]
            ?.trim()
            .toLowerCase();

        if (forwardedProto === "http" || forwardedProto === "https") {
            if (parsed.protocol !== `${forwardedProto}:`)
                return new Response("Forbidden", { status: 403 });
        } else if (appUrl) {
            const expected = new URL(appUrl);

            if (expected.host === host && parsed.protocol !== expected.protocol)
                return new Response("Forbidden", { status: 403 });
        }

        return undefined;
    } catch {
        // Reject malformed Origin headers (e.g. "null" or invalid URLs) instead of throwing ERR_INVALID_URL.
    }

    return new Response("Forbidden", { status: 403 });
}
