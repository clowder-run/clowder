/**
 * Browsers send cookies on cross-site WebSocket handshakes and CORS does not apply,
 * so only accept sockets opened by pages served from this host.
 */
export function checkSocketOrigin(headers: Headers): Response | undefined {
    const origin = headers.get("origin");
    const host = headers.get("host");

    if (!origin || !host) return new Response("Forbidden", { status: 403 });

    try {
        if (new URL(origin).host === host) return undefined;
    } catch {
        // Reject malformed Origin headers (e.g. "null" or invalid URLs) instead of throwing ERR_INVALID_URL.
    }

    return new Response("Forbidden", { status: 403 });
}
