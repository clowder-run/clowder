package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

// Postgres's words when the archive ends before the time asked for. That's only possible when
// nothing was committed in between, since Clowder never asks for a time past what is archived.
const endedBeforeTarget = "recovery ended before configured recovery target was reached"

// walRequests is where a recovering Postgres asks for log files, inside the volume being restored:
// its own image has no WAL-G, and may not even be able to run it.
const walRequests = ".clowder-restore"

// fetchScript is Postgres's restore_command. It waits for `serve-wal` to fetch the file.
const fetchScript = `dir=$(dirname "$0")
: > "$dir/want.$1"
while :; do
    [ -e "$dir/have.$1" ] && exec mv "$dir/have.$1" "$2"
    [ -e "$dir/none.$1" ] && { rm -f "$dir/none.$1"; exit 1; }
    # Above 125 stops the recovery instead of ending it early.
    [ -e "$dir/failed" ] && exit 200
    sleep 0.05
done
`

func (a *agent) restorePostgres(ctx context.Context, restore Restore) error {
	source := restore.Source
	if source == nil {
		return errors.New("this backup doesn't say which Postgres it came from")
	}

	snapshot := restore.Snapshot
	// Clowder names the backup along with the Postgres it knows it came from.
	if snapshot == "" && restore.Target != nil {
		backups, err := a.walgBackups(ctx, restore.ID, restore.Storage)
		if err != nil {
			return err
		}
		var finished time.Time
		for _, backup := range backups {
			if !backup.FinishTime.After(*restore.Target) && backup.FinishTime.After(finished) {
				snapshot, finished = backup.Name, backup.FinishTime
			}
		}
	}
	if snapshot == "" {
		return errors.New("there is no backup from before that time")
	}

	volume := restore.Volume + ":" + source.Mount
	requests := filepath.Join(source.Mount, walRequests)
	prefix := "clowder-backup-" + restore.ID
	defer a.docker.remove(prefix)
	if _, err := a.docker.start(ctx, helper{
		name: prefix, entrypoint: "wal-g", env: restore.Storage.walgEnv(), volumes: []string{volume},
	}, "backup-fetch", source.Data, snapshot); err != nil {
		return err
	}
	if _, err := a.docker.start(ctx, helper{name: prefix, entrypoint: "sh", volumes: []string{volume}},
		"-euc", `mkdir -p "$1"
printf %s "$2" > "$1/fetch.sh"
rm -f "$3/standby.signal" "$3/postmaster.pid"
touch "$3/recovery.signal"
chown -R "$4" "$5"
chmod 700 "$3"`, "sh", requests, fetchScript, source.Data, source.Owner, source.Mount); err != nil {
		return err
	}

	walServer := prefix + "-wal"
	defer a.docker.remove(walServer)
	if _, err := a.docker.start(ctx, helper{
		name: walServer, entrypoint: "clowder-backup", env: restore.Storage.walgEnv(),
		volumes: []string{volume}, detach: true,
	}, "serve-wal", requests); err != nil {
		return err
	}

	target := []string{"-c", "recovery_target=immediate"}
	if restore.Target != nil {
		target = []string{"-c", "recovery_target_time=" + restore.Target.UTC().Format("2006-01-02 15:04:05.999999+00")}
	}
	server := prefix + "-server"
	defer a.docker.remove(server)
	err := a.recover(ctx, server, walServer, volume, *source, target)
	if err != nil && restore.Target != nil && strings.Contains(err.Error(), endedBeforeTarget) {
		err = a.recover(ctx, server, walServer, volume, *source, nil)
	}
	if err != nil {
		return err
	}

	a.docker.remove(walServer)
	_, err = a.docker.start(ctx, helper{name: prefix, entrypoint: "rm", volumes: []string{volume}}, "-rf", requests)
	return err
}

// recover starts the original Postgres on the restored files, waits until it has replayed the log
// up to the target, and stops it again.
func (a *agent) recover(ctx context.Context, server, walServer, volume string, source Source, target []string) error {
	a.docker.remove(server)
	args := []string{
		"run", "--detach", "--name", server, "--label", labelJob, "--network", "none", "--user", source.Owner,
		"--volume", volume, "--env", "PGDATA=" + source.Data, "--entrypoint", "postgres", source.Image,
		"-c", "restore_command=sh " + filepath.Join(source.Mount, walRequests, "fetch.sh") + " %f %p",
		"-c", "recovery_target_action=promote", "-c", "listen_addresses=",
		// Lets it recover with fewer connections or workers than the original was started with.
		"-c", "hot_standby=off", "-c", "archive_mode=off",
	}
	if _, err := a.docker.run(ctx, nil, append(args, target...)...); err != nil {
		return err
	}

	for {
		if err := sleep(ctx, time.Second); err != nil {
			return err
		}
		// Without hot standby, it only takes connections once it's done.
		if _, err := a.docker.run(ctx, nil, "exec", server, "pg_isready", "--quiet"); err == nil {
			break
		}
		if helper, err := a.docker.inspect(ctx, walServer); err != nil || !helper.State.Running {
			return fmt.Errorf("fetching the write-ahead log failed: %s", a.docker.logs(ctx, walServer, 3))
		}
		info, err := a.docker.inspect(ctx, server)
		if err != nil {
			return err
		}
		if !info.State.Running {
			return errors.New(a.docker.logs(ctx, server, 6))
		}
	}

	return a.stopServer(ctx, server)
}

// stopServer ends a server that ran on restored files, and makes sure it left them complete.
func (a *agent) stopServer(ctx context.Context, server string) error {
	if _, err := a.docker.run(ctx, nil, "stop", "--time", "300", server); err != nil {
		return err
	}
	info, err := a.docker.inspect(ctx, server)
	if err != nil {
		return err
	}
	if info.State.ExitCode != 0 {
		return fmt.Errorf("the restored database didn't stop cleanly: %s", a.docker.logs(ctx, server, 3))
	}
	return nil
}

// walMissing is WAL-G's exit code for a file the bucket doesn't have.
const walMissing = 74

// handOver gives a fetched file to the user the directory belongs to, which Postgres runs as.
func handOver(part, path string) error {
	info, err := os.Stat(filepath.Dir(path))
	if err != nil {
		return err
	}
	owner := info.Sys().(*syscall.Stat_t)
	if err := os.Chown(part, int(owner.Uid), int(owner.Gid)); err != nil {
		return err
	}
	return os.Rename(part, path)
}

// serveWAL fetches the log files a recovering Postgres asks for, until it's stopped. A file that
// was missing once stays missing: log that arrives while it recovers is from after its target.
func serveWAL(ctx context.Context, dir string) error {
	missing := map[string]bool{}
	for {
		wanted, err := filepath.Glob(filepath.Join(dir, "want.*"))
		if err != nil {
			return err
		}
		for _, request := range wanted {
			name := strings.TrimPrefix(filepath.Base(request), "want.")
			// Remove the request marker before publishing have/none so a fast repeat request for
			// the same file is never deleted by this iteration.
			if err := os.Remove(request); err != nil {
				return err
			}
			if err := fetchWAL(ctx, dir, name, missing); err != nil {
				_ = os.WriteFile(filepath.Join(dir, "failed"), nil, 0o600)
				return err
			}
		}
		if err := sleep(ctx, 50*time.Millisecond); err != nil {
			return nil
		}
	}
}

func fetchWAL(ctx context.Context, dir, name string, missing map[string]bool) error {
	if missing[name] {
		return os.WriteFile(filepath.Join(dir, "none."+name), nil, 0o600)
	}
	part := filepath.Join(dir, "part")
	var output []byte
	var err error
	for attempt := range 10 {
		if output, err = exec.CommandContext(ctx, "wal-g", "wal-fetch", name, part).CombinedOutput(); err == nil {
			return handOver(part, filepath.Join(dir, "have."+name))
		}
		if exitCode(err) == walMissing {
			listing, err := exec.CommandContext(ctx, "wal-g", "st", "ls", "-r").Output()
			if err != nil {
				return fmt.Errorf("list the bucket: %w", err)
			}
			if next := segmentAfter(string(listing), name); next != "" {
				return fmt.Errorf("the write-ahead log has a gap: %s is missing before %s", name, next)
			}
			missing[name] = true
			return os.WriteFile(filepath.Join(dir, "none."+name), nil, 0o600)
		}
		_ = os.Remove(part)
		if err := sleep(ctx, time.Duration(attempt+1)*2*time.Second); err != nil {
			return err
		}
	}
	return fmt.Errorf("could not fetch %s: %s", name, lastLines(string(output), 2))
}

var segment = regexp.MustCompile(`wal_005/([0-9A-F]{24})\b`)

// segmentAfter finds a piece of log in a bucket's listing that is newer than the missing one, on
// the same timeline. Postgres can't tell that from the end of the log, and would stop early.
func segmentAfter(listing, missing string) string {
	// Others are timeline histories, which most databases have none of.
	if len(missing) != 24 {
		return ""
	}
	for _, match := range segment.FindAllStringSubmatch(listing, -1) {
		if match[1] > missing && match[1][:8] == missing[:8] {
			return match[1]
		}
	}
	return ""
}
