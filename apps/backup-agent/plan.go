package main

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
)

const (
	kindVolume   = "volume"
	kindPostgres = "postgres"
	// kindMySQL is a MySQL or MariaDB, dumped into restic.
	kindMySQL = "mysql"
)

// Plan is everything this machine has to back up or restore. Clowder replaces it as a whole, and
// the agent works from its copy on disk, so it keeps going while Clowder is down.
type Plan struct {
	Backups  []Backup  `json:"backups"`
	Restores []Restore `json:"restores"`
	// Leaving are backups this machine no longer makes. Their state stays until Clowder has read how
	// they ended, and says once nothing writes to their bucket anymore.
	Leaving []string `json:"leaving,omitempty"`
}

// Storage is where one backup lives: a prefix of its own in a bucket, encrypted with its own key.
type Storage struct {
	Endpoint  string `json:"endpoint"`
	Region    string `json:"region"`
	PathStyle bool   `json:"pathStyle"`
	Bucket    string `json:"bucket"`
	Prefix    string `json:"prefix"`
	AccessKey string `json:"accessKey"`
	SecretKey string `json:"secretKey"`
	// Key is 32 bytes in hex: WAL-G's encryption key, and restic's password as it is.
	Key string `json:"key"`
}

type Backup struct {
	ID      string  `json:"id"`
	Kind    string  `json:"kind"`
	Storage Storage `json:"storage"`
	// Volume is the Docker volume to back up, or the one a database's data is in.
	Volume string `json:"volume,omitempty"`
	// Service is the Uncloud service of a database.
	Service string `json:"service,omitempty"`
	// System identifies the database the bucket has a backup of, for an agent that doesn't know.
	System   string   `json:"system,omitempty"`
	Schedule Schedule `json:"schedule"`
	Keep     Keep     `json:"keep"`
	// PITR archives Postgres's write-ahead log all the time, not just during a backup.
	PITR bool `json:"pitr,omitempty"`
	// Request changes when someone asks for a backup right now.
	Request string `json:"request,omitempty"`
}

// Keep says which volume backups stay: all of the last Days, and then the newest of so many
// hours, days, weeks, months and years, like restic's --keep options. Postgres only has Days.
type Keep struct {
	Days    int `json:"days"`
	Last    int `json:"last,omitempty"`
	Hourly  int `json:"hourly,omitempty"`
	Daily   int `json:"daily,omitempty"`
	Weekly  int `json:"weekly,omitempty"`
	Monthly int `json:"monthly,omitempty"`
	Yearly  int `json:"yearly,omitempty"`
}

type Restore struct {
	ID      string  `json:"id"`
	Kind    string  `json:"kind"`
	Storage Storage `json:"storage"`
	// Volume is the empty Docker volume to fill.
	Volume string `json:"volume"`
	// Snapshot is the backup to restore. Empty with Target, which picks the last one before it.
	Snapshot string     `json:"snapshot,omitempty"`
	Target   *time.Time `json:"target,omitempty"`
	Source   *Source    `json:"source,omitempty"`
}

// Source is what restoring a database needs to know about the server it came from.
type Source struct {
	Image string `json:"image"`
	// Mount is where the volume was mounted, and Data is the data directory inside it.
	Mount string `json:"mount"`
	Data  string `json:"data"`
	// Owner is the "uid:gid" of the files in it, for Postgres.
	Owner string `json:"owner"`
	// Options are what a new MySQL has to start with to be like it.
	Options []string `json:"options,omitempty"`
}

// retryAfter spaces out attempts at a backup that keeps failing.
const retryAfter = time.Hour

// due says whether a backup should start now, and what started it.
func due(backup Backup, state BackupState, now time.Time) (string, bool, error) {
	if backup.Request != "" && backup.Request != state.Request {
		return "manual", true, nil
	}
	if state.NeedsBackup {
		return "schedule", !waits(state, now), nil
	}

	occurrence, err := backup.Schedule.lastOccurrence(now)
	if err != nil {
		return "", false, err
	}
	since := slices.DeleteFunc(slices.Clone(state.Runs), func(run Run) bool { return run.StartedAt.Before(occurrence) })
	if slices.ContainsFunc(since, Run.settles) {
		return "", false, nil
	}

	// The first backup never waits for the schedule: nothing covers any occurrence yet.
	return "schedule", !waits(BackupState{Runs: since}, now), nil
}

// waits says whether the last attempt is too recent for another one.
func waits(state BackupState, now time.Time) bool {
	if len(state.Runs) == 0 {
		return false
	}
	last := state.Runs[len(state.Runs)-1]
	return (last.Status == statusFailed || last.Status == statusStopped) && !last.Interrupted &&
		now.Before(last.FinishedAt.Add(retryAfter))
}

// settles says whether the schedule is satisfied: one someone stopped isn't started over.
func (r Run) settles() bool { return r.Status == statusCompleted || r.Status == statusStopped }

// lists says whether the plan still has a backup.
func (p Plan) lists(id string) bool {
	return slices.ContainsFunc(p.Backups, func(backup Backup) bool { return backup.ID == id })
}

// nextBackup is when the schedule wants the first backup after the last one, which is in the past
// when that is overdue. Zero before the first.
func nextBackup(backup Backup, state BackupState) time.Time {
	for _, run := range slices.Backward(state.Runs) {
		if run.settles() {
			next, _ := backup.Schedule.next(run.StartedAt)
			return next
		}
	}
	return time.Time{}
}

// reachable fails fast when the bucket's server doesn't answer: WAL-G would retry for hours.
func (s Storage) reachable(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodHead, s.Endpoint, nil)
	if err != nil {
		return err
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return fmt.Errorf("couldn't reach the bucket: %w", err)
	}
	// Any answer will do. Whether the keys work shows in the backup itself.
	return response.Body.Close()
}

func (s Storage) resticEnv() map[string]string {
	return map[string]string{
		"RESTIC_REPOSITORY": "s3:" + strings.TrimSuffix(s.Endpoint, "/") + "/" + s.Bucket + "/" + s.Prefix + "/restic",
		"RESTIC_PASSWORD":   s.Key,
		"RESTIC_CACHE_DIR":  "/cache",
		// How often it reports its progress: every five seconds.
		"RESTIC_PROGRESS_FPS":   "0.2",
		"AWS_ACCESS_KEY_ID":     s.AccessKey,
		"AWS_SECRET_ACCESS_KEY": s.SecretKey,
		"AWS_DEFAULT_REGION":    s.Region,
	}
}

func (s Storage) resticArgs(args ...string) []string {
	lookup := "dns"
	if s.PathStyle {
		lookup = "path"
	}
	return append([]string{"-o", "s3.bucket-lookup=" + lookup}, args...)
}

func (s Storage) walgEnv() map[string]string {
	return map[string]string{
		"WALG_S3_PREFIX":               "s3://" + s.Bucket + "/" + s.Prefix,
		"AWS_ENDPOINT":                 s.Endpoint,
		"AWS_REGION":                   s.Region,
		"AWS_S3_FORCE_PATH_STYLE":      fmt.Sprint(s.PathStyle),
		"AWS_ACCESS_KEY_ID":            s.AccessKey,
		"AWS_SECRET_ACCESS_KEY":        s.SecretKey,
		"WALG_LIBSODIUM_KEY":           s.Key,
		"WALG_LIBSODIUM_KEY_TRANSFORM": "hex",
		"WALG_COMPRESSION_METHOD":      "zstd",
	}
}
