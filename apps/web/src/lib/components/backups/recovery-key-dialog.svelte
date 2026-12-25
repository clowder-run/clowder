<!-- What it takes to restore without Clowder: where the backup is, its key and the commands. -->
<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { downloadText } from "$lib/utils";
    import { createMutation } from "@tanstack/svelte-query";
    import { onMount } from "svelte";

    let {
        name,
        backupId,
        onclose,
    }: {
        name: string;
        backupId: string;
        onclose: () => void;
    } = $props();

    // A mutation, since every look is recorded in the audit log and must not be cached.
    const keyState = createMutation(() =>
        orpc.backups.recoveryKey.mutationOptions(),
    );

    onMount(() => keyState.mutate({ backupId }));

    const text = $derived.by(() => {
        const recovery = keyState.data;

        if (!recovery) return "";

        const { bucket, endpoint, key, prefix, region } = recovery;

        // The agent addresses the bucket the same way.
        const restic = `restic -o s3.bucket-lookup=${recovery.forcePathStyle ? "path" : "dns"}`;

        const keys = [
            "export AWS_ACCESS_KEY_ID=your-access-key",
            "export AWS_SECRET_ACCESS_KEY=your-secret-key",
        ];

        return recovery.kind !== "postgres"
            ? [
                  ...keys,
                  `export AWS_DEFAULT_REGION=${region}`,
                  `export RESTIC_REPOSITORY=s3:${endpoint}/${bucket}/${prefix}/restic`,
                  `export RESTIC_PASSWORD=${key}`,
                  `${restic} snapshots`,
                  ...(recovery.kind === "volume"
                      ? [
                            `${restic} restore latest:/data --target ./restored`,
                        ]
                      : [
                            `${restic} dump latest /dump.sql > dump.sql`,
                            "",
                            "# Then load it into an empty server of the same version. Its accounts and",
                            "# their passwords, root's too, are the backup's after that.",
                            "# MySQL's command is mysql.",
                            "mariadb --user=root --password --binary-mode < dump.sql",
                        ]),
              ].join("\n")
            : [
                  ...keys,
                  `export AWS_REGION=${region}`,
                  `export AWS_ENDPOINT=${endpoint}`,
                  `export AWS_S3_FORCE_PATH_STYLE=${recovery.forcePathStyle}`,
                  `export WALG_S3_PREFIX=s3://${bucket}/${prefix}`,
                  `export WALG_LIBSODIUM_KEY=${key}`,
                  "export WALG_LIBSODIUM_KEY_TRANSFORM=hex",
                  "wal-g backup-list",
                  "wal-g backup-fetch ./restored LATEST",
                  "",
                  "# Then replay the log with the same major version of Postgres, as the user",
                  "# that owns ./restored, with wal-g installed and the variables above set.",
                  "# For an earlier time, also add: -c recovery_target_time='2026-01-31 12:00:00+00'",
                  "chmod 700 ./restored",
                  "touch ./restored/recovery.signal",
                  `postgres -D ./restored -c restore_command='wal-g wal-fetch "%f" "%p"' -c recovery_target_action=promote`,
              ].join("\n");
    });
</script>

<Dialog
    bind:open={
        () => true,
        (open) => {
            if (!open) onclose();
        }
    }
>
    <DialogContent class="sm:max-w-xl">
        <DialogHeader>
            <DialogTitle class="truncate">
                Recovery key of {name}
            </DialogTitle>
        </DialogHeader>
        <DialogPanel class="space-y-4">
            <p class="text-sm text-muted-foreground">
                Keep this somewhere other than Clowder. Without it,
                nobody can read these backups if Clowder's database is
                lost.
            </p>
            {#if keyState.error}
                <Alert variant="error" role="alert">
                    <AlertDescription>
                        {keyState.error.message}
                    </AlertDescription>
                </Alert>
            {:else if text}
                <pre
                    class="overflow-x-auto rounded-lg border bg-code p-4 font-mono text-[13px] leading-6 dark:bg-black/20">{text}</pre>
            {:else}
                <Skeleton loading label="Loading the recovery key">
                    <p class="h-40">Recovery key</p>
                </Skeleton>
            {/if}
        </DialogPanel>
        <DialogFooter>
            <Button variant="outline" onclick={onclose}>Close</Button>
            <Button
                disabled={!text}
                onclick={() =>
                    downloadText(
                        `${name}-recovery-key.txt`,
                        `${text}\n`,
                    )}
            >
                Download
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
