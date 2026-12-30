import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
    backupNotice,
    clusterNotice,
    deploymentNotice,
    formatDuration,
    type SettledDeployment,
} from "../../packages/workflows/src/notifications/notice";
import {
    discord,
    render,
    slack,
    telegram,
} from "../../packages/workflows/src/notifications/render";
import { post } from "../../packages/workflows/src/notifications/send";

const failed: SettledDeployment = {
    id: "0b6c3f3e-0000-4000-8000-000000000001",
    name: "DeployResource",
    status: "failed",
    error: "Image <app> not found\n```\n@everyone",
    metadata: {
        source: "github",
        trigger: "webhook",
        commit: { sha: "abcdef1234567890", message: "Fix @everyone <b>bug</b>\n\nlong body" },
    },
    createdAt: new Date("2026-11-23T10:00:00Z"),
    finishedAt: new Date("2026-11-23T10:01:05Z"),
    cluster: { id: "c1", name: "prod", organizationId: "org" },
    resource: { id: "r1", name: "api" },
    project: { id: "p1", name: "Shop" },
    environment: { id: "e1", name: "Production" },
};

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("deployment notices", () => {
    it("describes a failed resource deployment with its facts and link", () => {
        vi.stubEnv("APP_URL", "https://clowder.example.com");
        const notice = deploymentNotice(failed)!;

        expect(notice.event).toBe("deployment.failed");
        expect(notice.title).toBe("api failed to deploy");
        expect(notice.url).toBe(`https://clowder.example.com/deployments/${failed.id}`);
        expect(notice.facts).toEqual([
            { label: "Project", value: "Shop" },
            { label: "Environment", value: "Production" },
            { label: "Cluster", value: "prod" },
            { label: "Trigger", value: "Git push" },
            { label: "Commit", value: "abcdef1 Fix @everyone <b>bug</b>" },
            { label: "Duration", value: "1m 05s" },
        ]);
    });

    it("leaves links out without APP_URL and skips unsettled deployments", () => {
        vi.stubEnv("APP_URL", "");
        expect(deploymentNotice({ ...failed, status: "ready" })!.url).toBeNull();
        expect(deploymentNotice({ ...failed, status: "cancelled" })).toBeNull();
        expect(deploymentNotice({ ...failed, status: "running" })).toBeNull();
    });

    it("puts what an error means before the error, which may be cut", () => {
        const error = "write /var/lib/docker: no space left on device";

        expect(deploymentNotice({ ...failed, error })!.detail).toMatch(
            /^A machine ran out of disk space\. .*\n\nwrite \/var\/lib\/docker/u,
        );
        expect(deploymentNotice(failed)!.detail).toBe(failed.error);

        // A build's error is only the command's exit code; its log says why.
        expect(
            deploymentNotice({
                ...failed,
                error: 'failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 1',
                log: ['npm error Missing script: "build"', "npm error A complete log is in /root"],
            })!.detail,
        ).toMatch(/^The build runs a script that package\.json doesn't have\./u);
    });

    it("formats durations", () => {
        expect(formatDuration(4_200)).toBe("4s");
        expect(formatDuration(3_725_000)).toBe("1h 02m");
    });
});

describe("cluster notices", () => {
    const at = new Date("2026-12-22T10:00:00Z");

    it("says what is wrong and links to the cluster", () => {
        vi.stubEnv("APP_URL", "https://clowder.example.com");

        const notice = clusterNotice(
            { id: "c1", name: "prod", problem: "degraded" },
            ["prod-2 is down"],
            at,
        );

        expect(notice.title).toBe("prod: prod-2 is down");
        expect(notice.detail).toBeNull();
        expect(telegram(notice, "-100").text).toContain(
            '<a href="https://clowder.example.com/clusters/c1">Open cluster</a>',
        );

        const { body } = render({ type: "webhook", url: "https://example.test" }, notice, "Hooks");

        expect(JSON.parse(body)).toMatchObject({
            event: "cluster.unhealthy",
            deployment: null,
            cluster: { id: "c1", name: "prod", problem: "degraded" },
        });
    });

    it("names the only issue, and counts several", () => {
        const degraded = (...issues: string[]) => {
            const { title, detail } = clusterNotice(
                { id: "c1", name: "prod", problem: "degraded" },
                issues,
                at,
            );

            return { title, detail };
        };

        const disk = "web-1 is running low on disk on /: 90% or more is used";

        expect(degraded(disk)).toEqual({
            title: "prod: web-1 is running low on disk on /",
            detail: "90% or more is used",
        });
        // A path can hold what usually ends the title.
        expect(degraded(disk.replace("on /", "on /srv/a: b"))).toEqual({
            title: "prod: web-1 is running low on disk on /srv/a: b",
            detail: "90% or more is used",
        });
        expect(degraded("web-2 did not respond: dial tcp: refused")).toEqual({
            title: "prod: web-2 did not respond",
            detail: "dial tcp: refused",
        });
        expect(degraded(disk, "web-2 is down")).toEqual({
            title: "Cluster prod has 2 problems",
            detail: `${disk}\nweb-2 is down`,
        });
    });

    it("opens a failing backup on the cluster's Backups tab", () => {
        vi.stubEnv("APP_URL", "https://clowder.example.com");

        const notice = backupNotice(
            { volume: "uploads", resource: "files", cluster: { id: "c1", name: "prod" } },
            "No space left on device",
            at,
        );

        expect(notice.title).toBe("Backing up files failed");
        expect(notice.url).toBe("https://clowder.example.com/clusters/c1?tab=backups");
    });

    it("announces a recovery", () => {
        const notice = clusterNotice({ id: "c1", name: "prod", problem: null }, [], at);

        expect(notice).toMatchObject({
            event: "cluster.recovered",
            tone: "success",
            title: "Cluster prod recovered",
            detail: null,
        });
    });
});

describe("channel messages", () => {
    const notice = deploymentNotice(failed)!;

    it("keeps Discord from pinging and from breaking out of the error block", () => {
        const payload = discord(notice, "sex defender");
        const embed = payload.embeds[0]!;

        expect(payload.allowed_mentions).toEqual({ parse: [] });
        expect(payload.username).toBe("sex defender");
        expect(embed.color).toBe(0xef4444);
        expect(embed.description).toMatch(/^```\n/u);
        expect(embed.description!.slice(4, -4)).not.toContain("```");
        expect(embed.fields.every((field) => field.value.length <= 256)).toBe(true);
    });

    it("keeps the webhook's own name when Discord would refuse the channel's", () => {
        expect(discord(notice, "Discord deploys").username).toBeUndefined();
        expect(discord(notice, "everyone").username).toBeUndefined();
        expect(discord(notice, "x".repeat(100)).username).toHaveLength(80);
    });

    it("clips long errors for Discord", () => {
        const embed = discord({ ...notice, detail: "x".repeat(10_000) }, "Deploys").embeds[0]!;

        expect(embed.description!.length).toBeLessThan(1600);
    });

    it("keeps Slack from pinging and from breaking out of the error block", () => {
        const [attachment] = slack({ ...notice, detail: "<!channel>\n`````\n&" }).attachments;

        expect(attachment!.color).toBe("#ef4444");
        expect(attachment!.text).toMatch(/^```\n&lt;!channel&gt;\n/u);
        expect(attachment!.text!.slice(4, -4)).not.toContain("```");
        expect(attachment!.text).toContain("&amp;");
        expect(attachment!.fields).toContainEqual({
            title: "Environment",
            value: "Production",
            short: true,
        });
    });

    it("escapes user text in Telegram's HTML", () => {
        const { text } = telegram(notice, "-100");

        expect(text).toContain("Image &lt;app&gt; not found");
        expect(text).toContain("Fix @everyone &lt;b&gt;bug&lt;/b&gt;");
        expect(text).not.toContain("<app>");
    });

    it("signs webhooks over the timestamp and body", () => {
        const delivery = render(
            { type: "webhook", url: "https://hooks.example.com", secret: "s3cret" },
            notice,
            "Hooks",
        );

        const timestamp = delivery.headers["x-clowder-timestamp"]!;

        const expected = createHmac("sha256", "s3cret")
            .update(`${timestamp}.${delivery.body}`)
            .digest("hex");

        expect(delivery.headers["x-clowder-signature"]).toBe(`sha256=${expected}`);
        expect(JSON.parse(delivery.body).deployment.status).toBe("failed");
        expect(
            render({ type: "webhook", url: "https://hooks.example.com" }, notice, "Hooks").headers,
        ).not.toHaveProperty("x-clowder-signature");
    });

    it("publishes ntfy as JSON to the server root with the token as a bearer", () => {
        const delivery = render(
            {
                type: "ntfy",
                serverUrl: "https://ntfy.example.com/",
                topic: "deploys",
                token: "tk_1",
            },
            notice,
            "Phone",
        );

        expect(delivery.url).toBe("https://ntfy.example.com");
        expect(delivery.headers.authorization).toBe("Bearer tk_1");
        expect(JSON.parse(delivery.body)).toMatchObject({ topic: "deploys", priority: 4 });
    });
});

describe("delivery", () => {
    const delivery = { headers: {}, body: "{}" };

    it("refuses loopback and metadata addresses, literal or resolved", async () => {
        const signal = AbortSignal.timeout(5_000);

        await expect(post({ ...delivery, url: "http://127.0.0.1:9/" }, signal)).rejects.toThrow(
            /won't call/u,
        );
        await expect(post({ ...delivery, url: "http://[::1]:9/" }, signal)).rejects.toThrow(
            /won't call/u,
        );
        await expect(
            post({ ...delivery, url: "http://169.254.169.254/latest" }, signal),
        ).rejects.toThrow(/won't call/u);
        await expect(post({ ...delivery, url: "http://localhost:9/" }, signal)).rejects.toThrow(
            /won't call/u,
        );
    });

    it("refuses other protocols", async () => {
        await expect(
            post({ ...delivery, url: "file:///etc/passwd" }, AbortSignal.timeout(1_000)),
        ).rejects.toThrow(/http and https/u);
    });
});
