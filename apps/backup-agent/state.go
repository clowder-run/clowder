package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

const (
	statusRunning   = "running"
	statusCompleted = "completed"
	statusFailed    = "failed"
	statusStopped   = "stopped"
)

// State is what the agent did, kept on disk next to the plan and read by Clowder.
type State struct {
	Version  string                  `json:"version"`
	Backups  map[string]BackupState  `json:"backups"`
	Restores map[string]RestoreState `json:"restores"`
}

type BackupState struct {
	// Request is the last on-demand request a run was started for.
	Request string `json:"request,omitempty"`
	Runs    []Run  `json:"runs"`
	// Snapshots names every backup the bucket still has, including ones from before this state.
	Snapshots []string `json:"snapshots,omitempty"`
	// StoredBytes is what the backup takes up in its bucket.
	StoredBytes int64 `json:"storedBytes"`
	// PITRFrom and PITRTo bound the times a Postgres backup can be restored to.
	PITRFrom *time.Time `json:"pitrFrom,omitempty"`
	PITRTo   *time.Time `json:"pitrTo,omitempty"`
	// PITRError says why the log isn't being archived.
	PITRError string `json:"pitrError,omitempty"`
	// ChainStart is when the unbroken run of archived log began.
	ChainStart *time.Time `json:"chainStart,omitempty"`
	// NeedsBackup is set when that run broke, since only a new backup can start another.
	NeedsBackup bool `json:"needsBackup,omitempty"`
	// Schedule is the one followed since ScheduledAt. Nothing before that can have been missed.
	Schedule    Schedule  `json:"schedule"`
	ScheduledAt time.Time `json:"scheduledAt,omitzero"`
	// System identifies the database a Postgres backup is of, and Replaced is set when there's another
	// in its place: the logs of two would overwrite each other. Clowder starts over then.
	System   string `json:"system,omitempty"`
	Replaced bool   `json:"replaced,omitempty"`
	// Released is set once a backup that left the plan has nothing running anymore.
	Released bool `json:"released,omitempty"`
	// Partial marks a status that leaves out older runs. Clowder asks for that backup alone then.
	Partial bool `json:"partial,omitempty"`
}

type Run struct {
	ID      string `json:"id"`
	Trigger string `json:"trigger"`
	// Kind is "full", "delta" or "snapshot".
	Kind       string     `json:"kind"`
	Status     string     `json:"status"`
	StartedAt  time.Time  `json:"startedAt"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
	// Snapshot names the backup in its bucket.
	Snapshot   string  `json:"snapshot,omitempty"`
	AddedBytes int64   `json:"addedBytes"`
	Error      string  `json:"error,omitempty"`
	Source     *Source `json:"source,omitempty"`
	// System identifies the database it's a backup of.
	System string `json:"system,omitempty"`
	// Expired runs were removed from the bucket when they got too old.
	Expired bool `json:"expired,omitempty"`
	// Interrupted runs stopped with the agent, so they're retried right away.
	Interrupted bool `json:"interrupted,omitempty"`
}

// maxRuns is how many of the latest runs stay listed whatever became of them. Older ones only do
// while their backup exists, so a schedule that fails every few minutes doesn't pile up.
const maxRuns = 50

// maxListed is how many runs of each backup Clowder gets at once when all of them don't fit.
const maxListed = 1000

func trimRuns(runs []Run) []Run {
	old := max(0, len(runs)-maxRuns)
	kept := slices.DeleteFunc(slices.Clone(runs[:old]), func(run Run) bool {
		return run.Status != statusCompleted || run.Expired
	})
	return append(kept, runs[old:]...)
}

type RestoreState struct {
	Status     string     `json:"status"`
	StartedAt  time.Time  `json:"startedAt"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
	Error      string     `json:"error,omitempty"`
	// Checked is set once the volume was found empty. What's in it from then on is the restore's.
	Checked bool `json:"checked,omitempty"`
}

type store struct {
	dir   string
	mutex sync.Mutex
	state State
	// plan is the one followed now, which may be newer than what a job started with.
	plan        Plan
	planVersion uint64
}

// readState reads what the agent did. Its maps are never nil, which Clowder would get as null.
func readState(dir string) (State, error) {
	var state State
	if err := readJSON(filepath.Join(dir, "state.json"), &state); err != nil {
		return State{}, err
	}
	if state.Backups == nil {
		state.Backups = map[string]BackupState{}
	}
	if state.Restores == nil {
		state.Restores = map[string]RestoreState{}
	}
	return state, nil
}

func openStore(dir string) (*store, error) {
	state, err := readState(dir)
	if err != nil {
		return nil, err
	}
	s := &store{dir: dir, state: state}
	s.state.Version = version

	// Whatever was running stopped with the previous agent.
	now := time.Now().UTC()
	for id, backup := range s.state.Backups {
		for i := range backup.Runs {
			if run := &backup.Runs[i]; run.Status == statusRunning {
				run.Status, run.FinishedAt, run.Interrupted = statusFailed, &now, true
				run.Error = "The backup agent restarted during this backup."
				// One asked for by hand is still wanted.
				if run.Trigger == "manual" {
					backup.Request = ""
				}
			}
		}
		s.state.Backups[id] = backup
	}
	for id, restore := range s.state.Restores {
		if restore.Status == statusRunning {
			restore.Status, restore.FinishedAt = statusFailed, &now
			restore.Error = "The backup agent restarted during this restore."
			s.state.Restores[id] = restore
		}
	}
	return s, s.save()
}

func (s *store) backup(id string) BackupState {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	state := s.state.Backups[id]
	state.Runs = append([]Run(nil), state.Runs...)
	return state
}

func (s *store) updateBackup(id string, change func(*BackupState)) error {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	state := s.state.Backups[id]
	change(&state)
	s.state.Backups[id] = state
	return s.save()
}

func (s *store) restore(id string) (RestoreState, bool) {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	state, found := s.state.Restores[id]
	return state, found
}

func (s *store) setRestore(id string, state RestoreState) error {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	s.state.Restores[id] = state
	return s.save()
}

// currentPlanVersion identifies the latest plan adopted, so a cleanup pass started under an
// earlier plan never releases a backup added to Leaving afterwards.
func (s *store) currentPlanVersion() uint64 {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	return s.planVersion
}

// adopt notes the schedules of a new plan, and since when they apply.
func (s *store) adopt(plan Plan, now time.Time) error {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	s.plan = plan
	s.planVersion++
	for _, backup := range plan.Backups {
		if state := s.state.Backups[backup.ID]; state.Schedule != backup.Schedule || state.Released {
			state.Schedule, state.ScheduledAt, state.Released = backup.Schedule, now, false
			s.state.Backups[backup.ID] = state
		}
	}
	return s.save()
}

// letGo releases the backups that are leaving, and drops what the plan doesn't list at all, unless
// something still works on them. A pass whose planVersion is stale does nothing; the next tick runs again.
func (s *store) letGo(planVersion uint64, busy func(string) bool) error {
	s.mutex.Lock()
	defer s.mutex.Unlock()
	if s.planVersion != planVersion {
		return nil
	}
	plan := s.plan
	changed := false
	for _, id := range plan.Leaving {
		if state := s.state.Backups[id]; !plan.lists(id) && !state.Released && !busy(id) {
			state.Released, changed = true, true
			s.state.Backups[id] = state
		}
	}
	before := len(s.state.Backups) + len(s.state.Restores)
	maps.DeleteFunc(s.state.Backups, func(id string, _ BackupState) bool {
		return !plan.lists(id) && !slices.Contains(plan.Leaving, id) && !busy(id)
	})
	maps.DeleteFunc(s.state.Restores, func(id string, _ RestoreState) bool {
		return !slices.ContainsFunc(plan.Restores, func(restore Restore) bool { return restore.ID == id }) && !busy(id)
	})
	if len(s.state.Backups)+len(s.state.Restores) != before {
		return errors.Join(s.save(), s.forgetLogs())
	}
	if changed {
		return s.save()
	}
	return nil
}

// forgetLogs removes the logs of backups that left the plan.
func (s *store) forgetLogs() error {
	dirs, err := os.ReadDir(filepath.Join(s.dir, "logs"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	for _, dir := range dirs {
		if _, found := s.state.Backups[dir.Name()]; !found {
			err = errors.Join(err, os.RemoveAll(filepath.Join(s.dir, "logs", dir.Name())))
		}
	}
	return err
}

func (s *store) save() error {
	return writeJSON(filepath.Join(s.dir, "state.json"), s.state)
}

func writeJSON(path string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return writeFile(path, data)
}

// writeFile replaces the file in one step and keeps it readable by root only: the plan has keys.
func writeFile(path string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func readJSON(path string, value any) error {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return json.Unmarshal(data, value)
}

// updateExisting is updateBackup for one that may have left the plan already.
func (s *store) updateExisting(id string, change func(*BackupState)) error {
	s.mutex.Lock()
	_, found := s.state.Backups[id]
	s.mutex.Unlock()
	if !found {
		return nil
	}
	return s.updateBackup(id, change)
}
