import { isBlockedAddress } from "@clowder/config/blocked-address";
import { describe, expect, it } from "vite-plus/test";

// [first, last] of each blocked range, then the addresses just outside it.
const ranges: [string, string, string[]][] = [
    ["0.0.0.0", "0.255.255.255", ["1.0.0.0"]],
    ["100.64.0.0", "100.127.255.255", ["100.63.255.255", "100.128.0.0"]],
    ["127.0.0.0", "127.255.255.255", ["126.255.255.255", "128.0.0.0"]],
    ["168.63.129.16", "168.63.129.16", ["168.63.129.15", "168.63.129.17"]],
    ["169.254.0.0", "169.254.255.255", ["169.253.255.255", "169.255.0.0"]],
    ["192.0.0.0", "192.0.0.255", ["191.255.255.255", "192.0.1.0"]],
    ["192.0.2.0", "192.0.2.255", ["192.0.1.255", "192.0.3.0"]],
    ["192.88.99.0", "192.88.99.255", ["192.88.98.255", "192.88.100.0"]],
    ["198.18.0.0", "198.19.255.255", ["198.17.255.255", "198.20.0.0"]],
    ["198.51.100.0", "198.51.100.255", ["198.51.99.255", "198.51.101.0"]],
    ["203.0.113.0", "203.0.113.255", ["203.0.112.255", "203.0.114.0"]],
    // Multicast and reserved run to the end of IPv4.
    ["224.0.0.0", "255.255.255.255", ["223.255.255.255"]],
    // Teredo and the other IETF protocol assignments.
    ["2001::", "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff", ["2000:ffff::", "2001:200::"]],
    ["2001:db8::", "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff", ["2001:db7:ffff::", "2001:db9::"]],
    // 6to4.
    ["2002::", "2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff", ["2001:ffff::", "2003::"]],
    // Outside global unicast, and the documentation range at its end.
    ["::", "1fff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", ["2000::"]],
    ["3fff::", "fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", ["3ffe:ffff::", "fc00::"]],
    ["fe00::", "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", ["fdff:ffff::"]],
    // Cloud metadata inside the otherwise allowed unique local range.
    ["fd00:ec2::254", "fd00:ec2::254", ["fd00:ec2::253", "fd00:ec2::255"]],
    ["fd20:ce::254", "fd20:ce::254", ["fd20:ce::253", "fd20:ce::255"]],
];

const blocked = [
    "::1",
    "fe80::1",
    "169.254.169.254",
    "100.100.100.200",
    "FD00:0EC2:0:0:0:0:0:0254",
    // IPv4-mapped, in dotted and hex form.
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:8.8.8.8",
    "::ffff:808:808",
    // NAT64, Teredo and 6to4.
    "64:ff9b::808:808",
    "64:ff9b:1::1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2002:7f00:1::1",
    // Not IP addresses.
    "",
    "localhost",
    "example.com",
    "1.2.3",
    "1.2.3.256",
    "010.0.0.1",
    "1.2.3.4/24",
    " 1.2.3.4",
    "[::1]",
    "[2606:4700::1111]",
    "2606:4700::1111::1",
];

const allowed = [
    "10.0.0.0",
    "10.255.255.255",
    "172.16.0.0",
    "172.31.255.255",
    "192.168.0.0",
    "192.168.255.255",
    "fc00::1",
    "fd7a:115c:a1e0::1",
    "1.1.1.1",
    "8.8.8.8",
    "2606:4700::1111",
    "2a00:1450:4001::200e",
];

describe("isBlockedAddress", () => {
    it.each(ranges)("blocks %s to %s", (first, last, outside) => {
        expect(isBlockedAddress(first), first).toBe(true);
        expect(isBlockedAddress(last), last).toBe(true);

        for (const address of outside) expect(isBlockedAddress(address), address).toBe(false);
    });

    it.each(blocked)("blocks %j", (address) => {
        expect(isBlockedAddress(address)).toBe(true);
    });

    it.each(allowed)("allows %s", (address) => {
        expect(isBlockedAddress(address)).toBe(false);
    });
});
