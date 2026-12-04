import { describe, expect, it } from "vite-plus/test";
import { dnsRecord } from "../../apps/web/src/lib/dns";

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
