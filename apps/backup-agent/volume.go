package main

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// resticHost is fixed, so the retention rules see all of a backup's snapshots as one series.
const resticHost = "clowder"

// resticIncomplete is the exit code of a backup that couldn't read some of the files.
const resticIncomplete = 3

func (a *agent) restic(ctx context.Context, id string, storage Storage, volumes []string, args ...string) (string, error) {
	return a.docker.start(ctx, helper{
		name:       "clowder-backup-" + id,
		entrypoint: "restic",
		volumes:    append([]string{cacheVolume + ":/cache"}, volumes...),
		env:        storage.resticEnv(),
		logged:     slices.Contains([]string{"backup", "forget"}, args[0]),
	}, storage.resticArgs(args...)...)
}

// databaseServer matches the processes whose files can't be copied while they run, in lines like
// `123 /usr/lib/postgresql/18/bin/postgres -D /data`. Images don't tell: many are only tools.
var databaseServer = regexp.MustCompile(`(?m)^\s*\d+\s+(?:\S*/)?(?:(postgres|mysqld|mariadbd|mongod|redis-server|valkey-server|dragonfly|clickhouse-server|clickhouse|influxd|influxdb3|cockroach|etcd):?(?:\s|$)|java\s.*(elasticsearch|opensearch|cassandra))`)

// refuseOutsideDatabase fails when a database Uncloud doesn't run uses the volume. Clowder only
// sees Uncloud's services, and checks those itself.
func (a *agent) refuseOutsideDatabase(ctx context.Context, volume string) error {
	output, err := a.docker.run(ctx, nil, "container", "ls", "--quiet", "--no-trunc", "--filter", "volume="+volume)
	if err != nil {
		return err
	}
	for _, id := range strings.Fields(output) {
		info, err := a.docker.inspect(ctx, id)
		if err != nil {
			// It stopped meanwhile.
			continue
		}
		if _, ours := info.Config.Labels[labelUncloudService]; ours {
			continue
		}
		processes, err := a.docker.run(ctx, nil, "container", "top", id, "-eo", "pid,args")
		if err != nil {
			if info, gone := a.docker.inspect(ctx, id); gone != nil || !info.State.Running {
				continue
			}
			return fmt.Errorf("couldn't tell whether %s, which uses this volume, runs a database: %w", info.Config.Image, err)
		}
		if databaseServer.MatchString(processes) {
			return fmt.Errorf("a database outside Uncloud (%s) uses this volume, and copying its files while it runs isn't a backup. Deploy it with Uncloud, or stop it first", info.Config.Image)
		}
	}
	return nil
}

func (a *agent) backupVolume(ctx context.Context, backup Backup, run *Run) error {
	// Docker would create a missing volume, and back up nothing.
	if _, err := a.docker.run(ctx, nil, "volume", "inspect", backup.Volume); err != nil {
		return fmt.Errorf("the volume %s isn't on this machine", backup.Volume)
	}
	if err := a.refuseOutsideDatabase(ctx, backup.Volume); err != nil {
		return err
	}

	if err := a.openRepository(ctx, backup); err != nil {
		return err
	}

	output, err := a.restic(ctx, backup.ID, backup.Storage, []string{backup.Volume + ":/data:ro"},
		"backup", "/data", "--host", resticHost, "--json")
	if err != nil && exitCode(err) != resticIncomplete {
		return err
	}
	if err != nil {
		run.Error = "Some files changed or couldn't be read, so they're missing from this backup."
	}
	return run.saved(output)
}

// openRepository makes sure restic can write to the backup's place in the bucket.
func (a *agent) openRepository(ctx context.Context, backup Backup) error {
	if _, err := a.restic(ctx, backup.ID, backup.Storage, nil, "cat", "config"); err != nil {
		// Exit code 10 means there is no repository yet.
		if exitCode(err) != 10 {
			return err
		}
		if _, err := a.restic(ctx, backup.ID, backup.Storage, nil, "init"); err != nil {
			return err
		}
	}
	// Clears what a killed command left, once it's half an hour old. A restore's lock stays, and
	// keeps its files from being pruned meanwhile.
	_, err := a.restic(ctx, backup.ID, backup.Storage, nil, "unlock")
	return err
}

// saved notes the snapshot restic says it made.
func (r *Run) saved(output string) error {
	summary, err := resticSummary(output)
	if err != nil {
		return err
	}
	r.Snapshot, r.AddedBytes = summary.Snapshot, summary.Added
	return nil
}

type resticResult struct {
	Type     string `json:"message_type"`
	Snapshot string `json:"snapshot_id"`
	Added    int64  `json:"data_added_packed"`
}

func resticSummary(output string) (resticResult, error) {
	for line := range strings.Lines(output) {
		var result resticResult
		if json.Unmarshal([]byte(line), &result) == nil && result.Type == "summary" && result.Snapshot != "" {
			return result, nil
		}
	}
	return resticResult{}, fmt.Errorf("restic saved no snapshot")
}

func (k Keep) resticArgs() []string {
	args := []string{"--keep-within", fmt.Sprintf("%dd", k.Days)}
	for _, rule := range []struct {
		name  string
		count int
	}{{"last", k.Last}, {"hourly", k.Hourly}, {"daily", k.Daily}, {"weekly", k.Weekly}, {"monthly", k.Monthly}, {"yearly", k.Yearly}} {
		if rule.count > 0 {
			args = append(args, "--keep-"+rule.name, fmt.Sprint(rule.count))
		}
	}
	return args
}

// expireSnapshots removes restic's snapshots older than the backup keeps, and says what is left.
func (a *agent) expireSnapshots(ctx context.Context, backup Backup) (map[string]bool, int64, error) {
	// Counts back from the latest snapshot, so the last one always stays.
	if _, err := a.restic(ctx, backup.ID, backup.Storage, nil,
		append([]string{"forget", "--host", resticHost, "--prune"}, backup.Keep.resticArgs()...)...); err != nil {
		return nil, 0, err
	}

	output, err := a.restic(ctx, backup.ID, backup.Storage, nil, "snapshots", "--json")
	if err != nil {
		return nil, 0, err
	}
	var snapshots []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(output), &snapshots); err != nil {
		return nil, 0, err
	}
	kept := map[string]bool{}
	for _, snapshot := range snapshots {
		kept[snapshot.ID] = true
	}

	output, err = a.restic(ctx, backup.ID, backup.Storage, nil, "stats", "--mode", "raw-data", "--json")
	if err != nil {
		return nil, 0, err
	}
	var stats struct {
		Size int64 `json:"total_size"`
	}
	return kept, stats.Size, json.Unmarshal([]byte(output), &stats)
}

func (a *agent) restoreVolume(ctx context.Context, restore Restore) error {
	_, err := a.restic(ctx, restore.ID, restore.Storage, []string{restore.Volume + ":/data"},
		"restore", restore.Snapshot+":/data", "--target", "/data")
	return err
}
