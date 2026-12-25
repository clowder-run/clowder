import { expect, it } from "vite-plus/test";
import { checkSocketOrigin } from "../../apps/web/src/lib/server/rpc-origin";

function makeHeaders(origin: string | null, host: string | null) {
    const headers = new Headers();

    if (origin !== null) headers.set("origin", origin);

    if (host !== null) headers.set("host", host);

    return headers;
}

it("accepts WebSocket upgrades when Origin host matches Host", () => {
    expect(
        checkSocketOrigin(makeHeaders("https://clowder.example", "clowder.example")),
    ).toBeUndefined();
    expect(
        checkSocketOrigin(makeHeaders("http://localhost:5173", "localhost:5173")),
    ).toBeUndefined();
});

it("returns 403 without throwing for malformed Origin headers", () => {
    for (const malformed of ["not-a-url", "://broken", "null", "http://[invalid"]) {
        const response = checkSocketOrigin(makeHeaders(malformed, "clowder.example"));

        expect(response).toBeInstanceOf(Response);
        expect(response?.status).toBe(403);
    }
});

it("returns 403 for missing or cross-origin headers", () => {
    expect(checkSocketOrigin(makeHeaders(null, "clowder.example"))?.status).toBe(403);
    expect(checkSocketOrigin(makeHeaders("https://clowder.example", null))?.status).toBe(403);
    expect(checkSocketOrigin(makeHeaders("https://evil.example", "clowder.example"))?.status).toBe(
        403,
    );
    expect(checkSocketOrigin(makeHeaders("http://localhost:3000", "localhost:5173"))?.status).toBe(
        403,
    );
});

it("rejects cross-scheme and non-http(s) Origin headers", () => {
    const forwarded = makeHeaders("http://clowder.example", "clowder.example");
    forwarded.set("x-forwarded-proto", "https");
    expect(checkSocketOrigin(forwarded)?.status).toBe(403);

    expect(
        checkSocketOrigin(
            makeHeaders("http://clowder.example", "clowder.example"),
            "https://clowder.example",
        )?.status,
    ).toBe(403);

    expect(
        checkSocketOrigin(
            makeHeaders("https://clowder.example", "clowder.example"),
            "https://clowder.example",
        ),
    ).toBeUndefined();

    expect(checkSocketOrigin(makeHeaders("ws://clowder.example", "clowder.example"))?.status).toBe(
        403,
    );

    // An inner proxy reporting X-Forwarded-Proto: http must not reject a legitimate https:// origin.
    const downgradedProxy = makeHeaders("https://clowder.example", "clowder.example");
    downgradedProxy.set("x-forwarded-proto", "http");
    expect(checkSocketOrigin(downgradedProxy)).toBeUndefined();
});
