package main

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"
)

const (
	kindVolume   = "volume"
	kindPostgres = "postgres"
)

// Plan is everything this machine has to back up or restore. Clowder replaces it as a whole, and
// the agent works from its copy on disk, so it keeps going while Clowder is down.
type Plan struct {
	Backups  []Backup  `json:"backups"`
	Restores []Restore `json:"restores"`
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
	// Volume is the Docker volume of a volume backup.
	Volume string `json:"volume,omitempty"`
	// Service is the Uncloud service of a Postgres backup.
	Service  string   `json:"service,omitempty"`
	Schedule Schedule `json:"schedule"`
	KeepDays int      `json:"keepDays"`
	// PITR archives Postgres's write-ahead log all the time, not just during a backup.
	PITR bool `json:"pitr,omitempty"`
	// Request changes when someone asks for a backup right now.
	Request string `json:"request,omitempty"`
}

type Schedule struct {
	// Every is "day" or "week".
	Every string `json:"every"`
	// Weekday is 0 (Sunday) to 6, for weekly backups.
	Weekday int `json:"weekday"`
	// At is "HH:MM" in TimeZone.
	At       string `json:"at"`
	TimeZone string `json:"timeZone"`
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

// Source is what restoring a Postgres backup needs to know about the server it came from.
type Source struct {
	Image string `json:"image"`
	// Mount is where the volume was mounted, and Data is PGDATA inside it.
	Mount string `json:"mount"`
	Data  string `json:"data"`
	// Owner is the "uid:gid" of the files in it.
	Owner string `json:"owner"`
}

// lastOccurrence is the latest time at or before now the schedule asked for a backup.
func (s Schedule) lastOccurrence(now time.Time) (time.Time, error) {
	location, err := time.LoadLocation(s.TimeZone)
	if err != nil {
		return time.Time{}, fmt.Errorf("unknown time zone %q", s.TimeZone)
	}
	at, err := time.Parse("15:04", s.At)
	if err != nil {
		return time.Time{}, fmt.Errorf("invalid time %q", s.At)
	}

	local := now.In(location)
	for back := range 8 {
		occurrence := time.Date(local.Year(), local.Month(), local.Day()-back,
			at.Hour(), at.Minute(), 0, 0, location)
		if occurrence.After(now) || (s.Every == "week" && int(occurrence.Weekday()) != s.Weekday) {
			continue
		}
		return occurrence, nil
	}
	return time.Time{}, fmt.Errorf("invalid schedule: every %q on weekday %d", s.Every, s.Weekday)
}

// retryAfter spaces out attempts at a backup that keeps failing.
const retryAfter = time.Hour

// due says whether a backup should start now, and what started it.
func due(backup Backup, state BackupState, now time.Time) (string, bool, error) {
	if backup.Request != "" && backup.Request != state.Request {
		return "manual", true, nil
	}
	if state.NeedsBackup {
		return "schedule", !recentlyFailed(state, now), nil
	}

	occurrence, err := backup.Schedule.lastOccurrence(now)
	if err != nil {
		return "", false, err
	}
	for _, run := range state.Runs {
		if run.Status == statusCompleted && !run.StartedAt.Before(occurrence) {
			return "", false, nil
		}
	}

	// The first backup never waits for the schedule: nothing covers any occurrence yet.
	return "schedule", !recentlyFailed(state, now), nil
}

func recentlyFailed(state BackupState, now time.Time) bool {
	if len(state.Runs) == 0 {
		return false
	}
	last := state.Runs[len(state.Runs)-1]
	return last.Status == statusFailed && !last.Interrupted && now.Before(last.FinishedAt.Add(retryAfter))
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
		"RESTIC_REPOSITORY":     "s3:" + strings.TrimSuffix(s.Endpoint, "/") + "/" + s.Bucket + "/" + s.Prefix + "/restic",
		"RESTIC_PASSWORD":       s.Key,
		"RESTIC_CACHE_DIR":      "/cache",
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
