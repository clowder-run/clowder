package main

import (
	"cmp"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	tick = 5 * time.Second
	// archiveEvery is how much of a Postgres database a disaster can lose at most.
	archiveEvery = time.Minute
	// jobTimeout ends a job that hangs, such as WAL-G with a wrong key, before the next day's.
	jobTimeout = 23 * time.Hour
	// maxJobs keeps backups from taking over a machine that also runs the apps.
	maxJobs = 2
	// archiving starts the key of the job that sends a database's log.
	archiving = "wal-"
)

type position struct {
	position string
	at       time.Time
}

type agent struct {
	dir    string
	docker *docker
	store  *store
	slots  chan struct{}

	mutex sync.Mutex
	busy  map[string]bool
	// cancels stops the run of each backup that has one.
	cancels map[string]context.CancelCauseFunc
	// pending is what was sent last and isn't known to have reached the bucket.
	pending map[string]position
	// sent is when each database's log was last sent.
	sent map[string]time.Time

	receiverLocks sync.Map
}

func newAgent(ctx context.Context, dir string) (*agent, error) {
	docker, err := newDocker(ctx)
	if err != nil {
		return nil, err
	}
	store, err := openStore(dir)
	if err != nil {
		return nil, err
	}
	return &agent{
		dir: dir, docker: docker, store: store, slots: make(chan struct{}, maxJobs),
		busy: map[string]bool{}, cancels: map[string]context.CancelCauseFunc{}, pending: map[string]position{}, sent: map[string]time.Time{},
	}, nil
}

func (a *agent) log(format string, args ...any) { log.Printf(format, args...) }

func planPath(dir string) string { return filepath.Join(dir, "plan.json") }

// run follows the plan on disk until it's stopped.
func (a *agent) run(ctx context.Context) error {
	var plan Plan
	var modified time.Time
	for {
		if info, err := os.Stat(planPath(a.dir)); err == nil && !info.ModTime().Equal(modified) {
			var next Plan
			if err := readJSON(planPath(a.dir), &next); err != nil {
				a.log("Reading the plan failed: %v", err)
			} else {
				plan, modified = next, info.ModTime()
				a.stopRemoved(plan)
				if err := a.store.adopt(plan, time.Now().UTC()); err != nil {
					a.log("Saving the state failed: %v", err)
				}
			}
		}
		if !modified.IsZero() {
			a.follow(ctx, plan)
		}
		if err := sleep(ctx, tick); err != nil {
			return nil
		}
	}
}

func (a *agent) follow(ctx context.Context, plan Plan) {
	now := time.Now()
	for _, restore := range plan.Restores {
		if _, known := a.store.restore(restore.ID); !known {
			a.job(ctx, restore.ID, true, func(ctx context.Context) { a.runRestore(ctx, restore) })
		}
	}

	archived := map[string]bool{}
	for _, backup := range plan.Backups {
		if backup.Kind == kindPostgres && backup.PITR {
			archived[backup.ID] = true
			if a.walDue(backup.ID, now) {
				a.job(ctx, archiving+backup.ID, false, func(ctx context.Context) { a.runArchive(ctx, backup) })
			}
		}

		trigger, start, err := due(backup, a.store.backup(backup.ID), now)
		if err != nil {
			a.log("Backup %s: %v", backup.ID, err)
		}
		if start {
			a.job(ctx, backup.ID, true, func(ctx context.Context) { a.runBackup(ctx, backup, trigger) })
		}
	}
	// Taken before looking for receivers, since one of these may be about to start one. Nothing new
	// starts for a backup that left the plan.
	planVersion := a.store.currentPlanVersion()
	working := a.working()
	a.job(ctx, "cleanup", false, func(ctx context.Context) {
		streaming, err := a.stopOldReceivers(ctx, archived, working)
		if err != nil {
			a.log("Looking for old log streams failed: %v", err)
			return
		}
		// A backup is only let go of once nothing of it writes to its bucket anymore: Clowder
		// deletes what's in there after that.
		if err := a.store.letGo(planVersion, func(id string) bool { return working[id] || streaming[id] || a.isBusy(id) }); err != nil {
			a.log("Saving the state failed: %v", err)
		}
	})
}

// working lists the backups and restores something runs for.
func (a *agent) working() map[string]bool {
	a.mutex.Lock()
	defer a.mutex.Unlock()
	ids := map[string]bool{}
	for key := range a.busy {
		ids[strings.TrimPrefix(key, archiving)] = true
	}
	return ids
}

// stopRemoved ends the runs of backups that left the plan.
func (a *agent) stopRemoved(plan Plan) {
	a.mutex.Lock()
	defer a.mutex.Unlock()
	for id, cancel := range a.cancels {
		if !plan.lists(id) {
			cancel(errStopped)
		}
	}
}

// job runs work in the background, once at a time per key. Limited jobs also wait for a slot.
func (a *agent) job(ctx context.Context, key string, limited bool, work func(context.Context)) {
	a.mutex.Lock()
	defer a.mutex.Unlock()
	if a.busy[key] {
		return
	}
	if limited {
		select {
		case a.slots <- struct{}{}:
		default:
			// The next tick tries again.
			return
		}
	}
	a.busy[key] = true
	go func() {
		ctx, cancel := context.WithTimeout(ctx, jobTimeout)
		defer func() {
			cancel()
			a.mutex.Lock()
			defer a.mutex.Unlock()
			delete(a.busy, key)
			if limited {
				<-a.slots
			}
		}()
		work(ctx)
	}()
}

func (a *agent) receiverLock(backupID string) *sync.Mutex {
	lock, _ := a.receiverLocks.LoadOrStore(backupID, &sync.Mutex{})
	return lock.(*sync.Mutex)
}

// walDue says whether a database's log needs a look: right after some was sent, until it has
// arrived, and then every minute.
func (a *agent) walDue(id string, now time.Time) bool {
	a.mutex.Lock()
	defer a.mutex.Unlock()
	_, waiting := a.pending[id]
	return waiting || now.Sub(a.sent[id]) >= archiveEvery
}

func (a *agent) pendingPosition(id string) (position, bool) {
	a.mutex.Lock()
	defer a.mutex.Unlock()
	pending, found := a.pending[id]
	return pending, found
}

func (a *agent) setPending(id, at string, when time.Time) {
	a.mutex.Lock()
	defer a.mutex.Unlock()
	a.pending[id], a.sent[id] = position{position: at, at: when}, when
}

func (a *agent) clearPending(id string) {
	a.mutex.Lock()
	defer a.mutex.Unlock()
	delete(a.pending, id)
}

func (a *agent) runBackup(ctx context.Context, backup Backup, trigger string) {
	run := Run{ID: rand.Text(), Trigger: trigger, Kind: "snapshot", Status: statusRunning, StartedAt: time.Now().UTC()}
	state := a.store.backup(backup.ID)
	log, err := openLog(a.dir, backup.ID, run.ID)
	if err != nil {
		a.log("Opening the log of a run failed: %v", err)
		return
	}
	defer log.file.Close()
	if err := a.store.updateBackup(backup.ID, func(state *BackupState) {
		state.Request = backup.Request
		state.Runs = trimRuns(append(state.Runs, run))
	}); err != nil {
		a.log("Saving the state failed: %v", err)
		return
	}

	// Only the backup itself can be stopped, not removing old ones after it.
	outer := withLog(ctx, log)
	ctx, cancel := context.WithCancelCause(outer)
	defer cancel(nil)
	a.mutex.Lock()
	a.cancels[backup.ID] = cancel
	a.mutex.Unlock()
	defer func() {
		a.mutex.Lock()
		defer a.mutex.Unlock()
		delete(a.cancels, backup.ID)
	}()
	go a.watchStop(ctx, cancel, backup.ID, run.ID)
	log.printf("Backing up %s", cmp.Or(backup.Service, backup.Volume))

	err = backup.Storage.reachable(ctx)
	if err != nil {
		// Reported below.
	} else if backup.Kind == kindPostgres {
		err = a.backupPostgres(ctx, backup, state, &run)
	} else if backup.Kind == kindMySQL {
		err = a.backupMySQL(ctx, backup, &run)
	} else {
		err = a.backupVolume(ctx, backup, &run)
	}
	stopped := errors.Is(context.Cause(ctx), errStopped)
	if ctx.Err() != nil && !stopped && !errors.Is(ctx.Err(), context.DeadlineExceeded) {
		// The agent is stopping. The next one marks the run as interrupted and retries it.
		return
	}

	finished := time.Now().UTC()
	run.Status, run.FinishedAt = statusCompleted, &finished
	switch {
	case err != nil && stopped:
		run.Status = statusStopped
		log.printf("Stopped")
	case err != nil:
		run.Status, run.Error = statusFailed, err.Error()
		a.log("Backup %s failed: %v", backup.ID, err)
		log.printf("ERROR: %v", err)
	default:
		log.printf("Backup finished, %s added", size(run.AddedBytes))
	}
	if err := a.store.updateBackup(backup.ID, func(state *BackupState) {
		for i := range state.Runs {
			if state.Runs[i].ID == run.ID {
				state.Runs[i] = run
			}
		}
		if run.settles() {
			state.NeedsBackup = false
		}
		if run.Status == statusCompleted {
			// Empty until expire has listed the bucket: this one alone would say the others are gone.
			if len(state.Snapshots) > 0 {
				state.Snapshots = append(state.Snapshots, run.Snapshot)
			}
			state.PITRFrom = recoverableFrom(*state)
		}
	}); err != nil {
		a.log("Saving the state failed: %v", err)
	}
	if err != nil {
		return
	}
	if run.Error != "" {
		log.printf("ERROR: %s", run.Error)
		if !completeSince(a.store.backup(backup.ID), time.Now().AddDate(0, 0, -backup.Keep.Days)) {
			log.printf("Keeping old backups, since no recent one is complete")
			return
		}
	}
	log.printf("Removing backups that got too old")
	a.expire(outer, backup)
	log.printf("Done")
}

// completeSince says whether a backup without missing files is recent enough to be kept.
func completeSince(state BackupState, since time.Time) bool {
	return slices.ContainsFunc(state.Runs, func(run Run) bool {
		return run.Status == statusCompleted && run.Error == "" && !run.Expired && run.StartedAt.After(since)
	})
}

// expire removes backups that got too old. It only ever runs after a new one succeeded.
func (a *agent) expire(ctx context.Context, backup Backup) {
	remove := a.expireSnapshots
	if backup.Kind == kindPostgres {
		remove = a.expirePostgres
	}
	kept, stored, err := remove(ctx, backup)
	if err != nil {
		a.log("Removing old backups of %s failed: %v", backup.ID, err)
		if log := logOf(ctx); log != nil {
			log.printf("ERROR: %v", err)
		}
		return
	}
	if err := a.store.updateBackup(backup.ID, func(state *BackupState) {
		state.StoredBytes = stored
		state.Snapshots = slices.Sorted(maps.Keys(kept))
		for i := range state.Runs {
			run := &state.Runs[i]
			run.Expired = run.Expired || (run.Snapshot != "" && !kept[run.Snapshot])
		}
		state.PITRFrom = recoverableFrom(*state)
	}); err != nil {
		a.log("Saving the state failed: %v", err)
	}
}

func (a *agent) runArchive(ctx context.Context, backup Backup) {
	message := ""
	if err := a.archive(ctx, backup); err != nil {
		if ctx.Err() != nil {
			return
		}
		message = err.Error()
	}
	if a.store.backup(backup.ID).PITRError == message {
		return
	}
	if err := a.store.updateBackup(backup.ID, func(state *BackupState) { state.PITRError = message }); err != nil {
		a.log("Saving the state failed: %v", err)
	}
}

func (a *agent) runRestore(ctx context.Context, restore Restore) {
	state := RestoreState{Status: statusRunning, StartedAt: time.Now().UTC()}
	if err := a.store.setRestore(restore.ID, state); err != nil {
		a.log("Saving the state failed: %v", err)
		return
	}

	err := a.checkEmpty(ctx, restore.Volume)
	if err == nil {
		state.Checked = true
		err = a.store.setRestore(restore.ID, state)
	}
	if err == nil {
		err = restore.Storage.reachable(ctx)
	}
	if err == nil && restore.Kind == kindPostgres {
		err = a.restorePostgres(ctx, restore)
	} else if err == nil && restore.Kind == kindMySQL {
		err = a.restoreMySQL(ctx, restore)
	} else if err == nil {
		err = a.restoreVolume(ctx, restore)
	}
	if ctx.Err() != nil && !errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return
	}

	finished := time.Now().UTC()
	state.Status, state.FinishedAt = statusCompleted, &finished
	if err != nil {
		state.Status, state.Error = statusFailed, err.Error()
		a.log("Restore %s failed: %v", restore.ID, err)
	}
	if err := a.store.setRestore(restore.ID, state); err != nil {
		a.log("Saving the state failed: %v", err)
	}
}

// checkEmpty makes sure a restore can never write over data.
func (a *agent) checkEmpty(ctx context.Context, volume string) error {
	if _, err := a.docker.run(ctx, nil, "volume", "inspect", volume); err != nil {
		return fmt.Errorf("the volume %s isn't on this machine", volume)
	}
	output, err := a.docker.start(ctx, helper{
		name: "clowder-backup-check-" + volume, entrypoint: "ls", volumes: []string{volume + ":/data:ro"},
	}, "-A", "/data")
	if err == nil && output != "" {
		err = fmt.Errorf("the volume %s already has data", volume)
	}
	return err
}

// stopOldReceivers ends log streaming for databases whose point-in-time recovery was turned off,
// and says which still stream.
func (a *agent) stopOldReceivers(ctx context.Context, archived, working map[string]bool) (map[string]bool, error) {
	ids, err := a.docker.containers(ctx, labelBackup, true)
	if err != nil {
		return nil, err
	}
	streaming := map[string]bool{}
	for _, id := range ids {
		info, err := a.docker.inspect(ctx, id)
		if err != nil {
			return nil, err
		}
		backupID := info.Config.Labels[labelBackup]
		// A backup without point-in-time recovery streams the log only while it runs.
		if archived[backupID] || working[backupID] || a.isBusy(backupID) {
			// The plan may have changed since.
			streaming[backupID] = true
			continue
		}
		if err := a.stopReceiver(ctx, backupID, info.Config.Labels[labelService]); err != nil {
			// The next tick tries again. Until then its slot stays, but a stopped one sends nothing.
			a.log("Stopping the log of backup %s failed: %v", backupID, err)
			if left, err := a.docker.inspect(ctx, id); err != nil || left.State.Running {
				streaming[backupID] = true
			}
			continue
		}
		if err := a.store.updateExisting(backupID, func(state *BackupState) {
			state.ChainStart, state.PITRFrom, state.PITRTo, state.PITRError = nil, nil, nil, ""
		}); err != nil {
			a.log("Saving the state failed: %v", err)
		}
	}
	return streaming, nil
}

// isBusy says whether something runs for a backup or restore.
func (a *agent) isBusy(id string) bool {
	return a.working()[id]
}

func sleep(ctx context.Context, duration time.Duration) error {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
