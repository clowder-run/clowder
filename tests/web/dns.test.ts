import { describe, expect, it } from "vite-plus/test";
import { dnsRecord, listenerServes } from "../../apps/web/src/lib/dns";

describe("dnsRecord", () => {
    it("points a hostname at an IP address with an A or AAAA record, apex or not", () => {
        expect(dnsRecord("example.com", "203.0.113.7").type).toBe("A");
        expect(dnsRecord("app.example.com", "2001:db8::7").type).toBe("AAAA");
    });

    it("points at another hostname with a CNAME, or an ALIAS at the zone apex", () => {
        expect(dnsRecord("app.example.com", "lb.example.net")).toEqual({
            type: "CNAME",
            name: "app.example.com",
            target: "lb.example.net",
        });
        expect(dnsRecord("example.com", "lb.example.net").type).toBe("ALIAS");
        expect(dnsRecord("*.example.com", "lb.example.net").type).toBe("ALIAS");
    });
});

describe("listenerServes", () => {
    it("serves every hostname without a listener hostname", () => {
        expect(listenerServes(null, "app.example.com")).toBe(true);
    });

    it("serves only the exact hostname otherwise", () => {
        expect(listenerServes("app.example.com", "app.example.com")).toBe(true);
        expect(listenerServes("app.example.com", "api.example.com")).toBe(false);
    });

    it("ignores case", () => {
        expect(listenerServes("app.example.com", "App.Example.com")).toBe(true);
        expect(listenerServes("*.example.com", "API.example.COM")).toBe(true);
    });

    it("serves one or more labels in front of a wildcard's domain, not the domain itself", () => {
        expect(listenerServes("*.example.com", "a.example.com")).toBe(true);
        expect(listenerServes("*.example.com", "a.b.example.com")).toBe(true);
        expect(listenerServes("*.example.com", "example.com")).toBe(false);
        expect(listenerServes("*.internal.example.com", "app.example.com")).toBe(false);
    });

    it("matches a wildcard domain against a listener that serves part of it", () => {
        expect(listenerServes("app.example.com", "*.example.com")).toBe(true);
        expect(listenerServes("*.a.example.com", "*.example.com")).toBe(true);
        expect(listenerServes("example.com", "*.example.com")).toBe(false);
    });
});
