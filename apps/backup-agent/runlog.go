package main

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	// maxLogs is how many of a backup's runs keep their log.
	maxLogs = 50
	// maxLogBytes is how much of a log Clowder gets: less than what the sidecar passes on.
	maxLogBytes = 256 << 10
)

var errStopped = errors.New("the backup was stopped")

// runLog is what a run's tools print, for someone to read while it goes on.
type runLog struct {
	mutex sync.Mutex
	file  *os.File
}

func logPath(dir, backup, run string) string {
	return filepath.Join(dir, "logs", backup, run+".log")
}

func stopPath(dir, backup, run string) string {
	return filepath.Join(dir, "logs", backup, run+".stop")
}

func openLog(dir, backup, run string) (*runLog, error) {
	path := logPath(dir, backup, run)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	if err := pruneLogs(filepath.Dir(path)); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	return &runLog{file: file}, err
}

// pruneLogs makes room for one more log.
func pruneLogs(dir string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	type found struct {
		name string
		at   time.Time
	}
	var logs []found
	for _, entry := range entries {
		if info, err := entry.Info(); err == nil {
			logs = append(logs, found{entry.Name(), info.ModTime()})
		}
	}
	slices.SortFunc(logs, func(a, b found) int { return cmp.Or(b.at.Compare(a.at), strings.Compare(a.name, b.name)) })
	for _, old := range logs[min(len(logs), maxLogs-1):] {
		if err := os.Remove(filepath.Join(dir, old.name)); err != nil {
			return err
		}
	}
	return nil
}

func (l *runLog) printf(format string, args ...any) {
	l.mutex.Lock()
	defer l.mutex.Unlock()
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	for line := range strings.Lines(fmt.Sprintf(format, args...)) {
		if line = strings.TrimSpace(line); line != "" {
			// A log that can't be written must not fail the backup.
			_, _ = fmt.Fprintf(l.file, "%s %s\n", now, line)
		}
	}
}

type logKey struct{}

func withLog(ctx context.Context, log *runLog) context.Context {
	return context.WithValue(ctx, logKey{}, log)
}

func logOf(ctx context.Context) *runLog {
	log, _ := ctx.Value(logKey{}).(*runLog)
	return log
}

// lineWriter passes a tool's output on to a log, one readable line at a time.
type lineWriter struct {
	log  *runLog
	rest []byte
}

func (w *lineWriter) Write(data []byte) (int, error) {
	w.rest = append(w.rest, data...)
	for {
		line, rest, found := bytes.Cut(w.rest, []byte("\n"))
		if !found {
			return len(data), nil
		}
		w.log.printf("%s", readable(string(line)))
		w.rest = rest
	}
}

func (w *lineWriter) flush() {
	w.log.printf("%s", readable(string(w.rest)))
	w.rest = nil
}

// readable drops the time WAL-G starts its lines with, and puts restic's JSON into words.
func readable(line string) string {
	if match := logPrefix.FindStringSubmatch(line); match != nil {
		line = line[len(match[0]):]
		if match[1] != "" && match[1] != "INFO" {
			line = match[1] + ": " + line
		}
		return line
	}

	var message struct {
		Type  string `json:"message_type"`
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
		Message     string  `json:"message"`
		Item        string  `json:"item"`
		PercentDone float64 `json:"percent_done"`
		FilesDone   int64   `json:"files_done"`
		TotalFiles  int64   `json:"total_files"`
		BytesDone   int64   `json:"bytes_done"`
		TotalBytes  int64   `json:"total_bytes"`
		FilesNew    int64   `json:"files_new"`
		FilesChange int64   `json:"files_changed"`
		Added       int64   `json:"data_added_packed"`
		Snapshot    string  `json:"snapshot_id"`
	}
	if !strings.HasPrefix(line, "{") || json.Unmarshal([]byte(line), &message) != nil {
		return line
	}
	switch message.Type {
	case "status":
		return fmt.Sprintf("%.0f%%: %d of %d files, %s of %s", message.PercentDone*100,
			message.FilesDone, message.TotalFiles, size(message.BytesDone), size(message.TotalBytes))
	case "error":
		return fmt.Sprintf("ERROR: %s: %s", message.Item, message.Error.Message)
	case "exit_error":
		return "ERROR: " + message.Message
	case "summary":
		return fmt.Sprintf("Saved snapshot %.8s: %d new and %d changed files, %s added", message.Snapshot,
			message.FilesNew, message.FilesChange, size(message.Added))
	default:
		return line
	}
}

func size(bytes int64) string {
	value, units := float64(bytes), []string{"B", "kB", "MB", "GB", "TB"}
	for value >= 1000 && len(units) > 1 {
		value, units = value/1000, units[1:]
	}
	if units[0] == "B" {
		return fmt.Sprintf("%d B", bytes)
	}
	return fmt.Sprintf("%.1f %s", value, units[0])
}

// printLog prints the end of a run's log.
func printLog(output io.Writer, dir, backup, run string) error {
	file, err := os.Open(logPath(dir, backup, run))
	if errors.Is(err, fs.ErrNotExist) {
		return errors.New("this backup's log is gone")
	}
	if err != nil {
		return err
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return err
	}
	cut := info.Size() > maxLogBytes
	if cut {
		if _, err := file.Seek(-maxLogBytes, io.SeekEnd); err != nil {
			return err
		}
	}
	data, err := io.ReadAll(io.LimitReader(file, maxLogBytes))
	if err != nil {
		return err
	}
	if cut {
		_, data, _ = bytes.Cut(data, []byte("\n"))
	}
	_, err = output.Write(data)
	return err
}

// stop asks the running agent to end a run, and waits until it did.
func stop(ctx context.Context, dir, backup, run string) error {
	running := func() (bool, error) {
		var state State
		err := readJSON(filepath.Join(dir, "state.json"), &state)
		return slices.ContainsFunc(state.Backups[backup].Runs, func(other Run) bool {
			return other.ID == run && other.Status == statusRunning
		}), err
	}

	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	for asked := false; ; asked = true {
		found, err := running()
		if err != nil {
			return err
		}
		if !found && !asked {
			return errors.New("this backup isn't running anymore")
		}
		if !found {
			return nil
		}
		if !asked {
			if err := os.WriteFile(stopPath(dir, backup, run), nil, 0o600); err != nil {
				return err
			}
		}
		if err := sleep(ctx, 300*time.Millisecond); err != nil {
			return errors.New("the backup didn't stop in time, but it's still being asked to")
		}
	}
}

// watchStop ends a run's context once someone asked to stop it.
func (a *agent) watchStop(ctx context.Context, cancel context.CancelCauseFunc, backup, run string) {
	path := stopPath(a.dir, backup, run)
	defer os.Remove(path)
	for sleep(ctx, time.Second) == nil {
		if _, err := os.Stat(path); err == nil {
			cancel(errStopped)
			return
		}
	}
}
