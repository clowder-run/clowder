// Command clowder-backup runs backups on one machine of a cluster, and keeps running them while
// Clowder is down. Clowder controls it by running its other commands in its container.
package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
	_ "time/tzdata"
)

// version is Clowder's release version, injected at build time with -X main.version.
var version = "dev"

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := command(ctx, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func command(ctx context.Context, args []string) error {
	dir := os.Getenv("STATE_DIR")
	if dir == "" {
		dir = "/state"
	}
	switch {
	case len(args) == 1 && args[0] == "run":
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
		a, err := newAgent(ctx, dir)
		if err != nil {
			return err
		}
		return a.run(ctx)
	case len(args) == 1 && args[0] == "apply":
		return apply(os.Stdin, dir)
	case len(args) == 1 && args[0] == "status":
		return status(os.Stdout, dir, "")
	case len(args) == 2 && args[0] == "status":
		return status(os.Stdout, dir, args[1])
	case len(args) == 3 && args[0] == "logs":
		return printLog(os.Stdout, dir, args[1], args[2])
	case len(args) == 3 && args[0] == "stop":
		return stop(ctx, dir, args[1], args[2])
	case len(args) == 2 && args[0] == "serve-wal":
		return serveWAL(ctx, args[1])
	default:
		return errors.New("usage: clowder-backup run | apply | status [backup] | logs <backup> <run> | stop <backup> <run> | serve-wal <directory>")
	}
}

// apply replaces the plan with the one on stdin, byte for byte, so Clowder can compare hashes. The
// running agent picks it up.
func apply(input io.Reader, dir string) error {
	data, err := io.ReadAll(input)
	if err != nil {
		return err
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&Plan{}); err != nil {
		return fmt.Errorf("read the plan: %w", err)
	}
	return writeFile(planPath(dir), data)
}

// maxStatus is how much of a command's output the sidecar passes on, with some room.
const maxStatus = 1000 << 10

// status prints the state and the plan's hash, gzipped in base64: of everything, or of one backup.
// Of more than fits, Clowder only gets each backup's latest runs.
func status(output io.Writer, dir, only string) error {
	var state State
	if err := readJSON(filepath.Join(dir, "state.json"), &state); err != nil {
		return err
	}
	if only != "" {
		maps.DeleteFunc(state.Backups, func(id string, _ BackupState) bool { return id != only })
		state.Restores = map[string]RestoreState{}
	}
	plan, err := os.ReadFile(planPath(dir))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	next, err := nextBackups(dir, state)
	if err != nil {
		return err
	}
	packed, err := pack(plan, next, state)
	if err != nil {
		return err
	}
	// Without a list of snapshots, Clowder leaves the ones it knows as they are.
	for limit := maxListed; len(packed) > maxStatus && limit > 0; limit /= 2 {
		for id, backup := range state.Backups {
			backup.Snapshots, backup.Partial = nil, true
			backup.Runs = backup.Runs[max(0, len(backup.Runs)-limit):]
			state.Backups[id] = backup
		}
		if packed, err = pack(plan, next, state); err != nil {
			return err
		}
	}
	_, err = io.WriteString(output, packed)
	return err
}

// accepts names the plan's newer fields and kinds this agent knows. It refuses a plan with any other
// field, and would take a kind it doesn't know for a volume's files.
var accepts = []string{"leaving", "system", kindMySQL}

func pack(plan []byte, next map[string]time.Time, state State) (string, error) {
	data, err := json.Marshal(struct {
		Plan    string   `json:"plan"`
		Accepts []string `json:"accepts"`
		// Next is when the schedule wants each backup to run again.
		Next map[string]time.Time `json:"next"`
		State
	}{fmt.Sprintf("%x", sha256.Sum256(plan)), accepts, next, state})
	if err != nil {
		return "", err
	}
	var packed bytes.Buffer
	writer := gzip.NewWriter(&packed)
	if _, err := writer.Write(data); err != nil {
		return "", err
	}
	if err := writer.Close(); err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(packed.Bytes()), nil
}

func nextBackups(dir string, state State) (map[string]time.Time, error) {
	next := map[string]time.Time{}
	info, err := os.Stat(planPath(dir))
	if errors.Is(err, fs.ErrNotExist) {
		return next, nil
	}
	if err != nil {
		return nil, err
	}
	var plan Plan
	if err := readJSON(planPath(dir), &plan); err != nil {
		return nil, err
	}
	for _, backup := range plan.Backups {
		if at := nextBackup(backup, state.Backups[backup.ID]); !at.IsZero() {
			// A new schedule can't have been missed before it was set. The agent may not know it yet.
			since := state.Backups[backup.ID].ScheduledAt
			if state.Backups[backup.ID].Schedule != backup.Schedule {
				since = info.ModTime()
			}
			if at.Before(since) {
				at = since
			}
			next[backup.ID] = at.UTC()
		}
	}
	return next, nil
}
