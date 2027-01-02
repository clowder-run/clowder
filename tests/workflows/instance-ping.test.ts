import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { instancePingCron, pingInstance } from "../../packages/workflows/src/instance-ping";

const fetchStub = vi.fn<typeof fetch>();

beforeEach(() => {
    vi.stubGlobal("fetch", fetchStub.mockResolvedValue(new Response()));
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T23:59:00Z") });
    vi.stubEnv("APP_VERSION", "1.2.3");
    vi.stubEnv("INSTANCE_PING", undefined);
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fetchStub.mockReset();
});

const ping = () => pingInstance(new AbortController().signal);

it("sends an empty request that says nothing about the install", async () => {
    await ping();

    expect(fetchStub).toHaveBeenCalledExactlyOnceWith("https://clowder.run/ping", {
        method: "POST",
        signal: expect.any(AbortSignal),
    });
});

it.each([
    ["turned off", "INSTANCE_PING", "false"],
    ["set to nothing", "INSTANCE_PING", ""],
    ["set to something else", "INSTANCE_PING", "0"],
    ["not a released image", "APP_VERSION", ""],
])("sends nothing when %s", async (_, name, value) => {
    vi.stubEnv(name, value);
    await ping();

    expect(fetchStub).not.toHaveBeenCalled();
});

it("skips a missed ping from an earlier day, but not today's", async () => {
    const [minute, hour] = instancePingCron().split(" ").map(Number);
    const slot = Date.UTC(2027, 0, 2, hour, minute);

    vi.setSystemTime(slot - 1);
    await ping();
    expect(fetchStub).not.toHaveBeenCalled();

    vi.setSystemTime(slot);
    await ping();
    expect(fetchStub).toHaveBeenCalledOnce();
});

it("ignores a failed request", async () => {
    fetchStub.mockRejectedValue(new TypeError("fetch failed"));

    await expect(ping()).resolves.toBeUndefined();
});

it("runs once a day, at a time that depends on the install", () => {
    vi.stubEnv("APP_URL", "https://a.example.com");
    const cron = instancePingCron();

    expect(cron).toMatch(/^[1-5]?\d (1?\d|2[0-3]) \* \* \*$/u);
    expect(instancePingCron()).toBe(cron);

    vi.stubEnv("APP_URL", "https://b.example.com");
    expect(instancePingCron()).not.toBe(cron);
});
