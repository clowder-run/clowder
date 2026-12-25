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

        // Reject insecure http:// origins when the deployment is known to be HTTPS, without
        // blocking legitimate https:// origins behind proxies that misreport X-Forwarded-Proto.
        if (parsed.protocol === "http:") {
            if (forwardedProto === "https") return new Response("Forbidden", { status: 403 });

            if (appUrl) {
                const expected = new URL(appUrl);

                if (expected.host === host && expected.protocol === "https:")
                    return new Response("Forbidden", { status: 403 });
            }
        }

        return undefined;
    } catch {
        // Reject malformed Origin headers (e.g. "null" or invalid URLs) instead of throwing ERR_INVALID_URL.
    }

    return new Response("Forbidden", { status: 403 });
}
