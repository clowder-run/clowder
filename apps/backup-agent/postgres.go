package main

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

const (
	// fullEvery is how old the last full backup may get. Backups in between only hold what changed.
	fullEvery = 7 * 24 * time.Hour
	// maxKeptWAL caps the log Postgres keeps for an agent that stopped, before it fills the disk.
	maxKeptWAL     = "10GB"
	archiveTimeout = 10 * time.Minute
)

// database is a running Postgres server on this machine.
type database struct {
	container containerInfo
	source    Source
	user      string
	password  string
}

// service finds a service's running container.
func (a *agent) service(ctx context.Context, name string) (containerInfo, error) {
	ids, err := a.docker.containers(ctx, labelUncloudService+"="+name, false)
	if err != nil {
		return containerInfo{}, err
	}
	if len(ids) == 0 {
		return containerInfo{}, fmt.Errorf("%s isn't running on this machine", name)
	}
	return a.docker.inspect(ctx, ids[0])
}

// dataMount is where a server mounts what holds its data. With a volume, it has to be that one.
func dataMount(info containerInfo, service, data, volume string) (string, error) {
	found, holder := "", ""
	for _, mount := range info.Mounts {
		if (data == mount.Destination || strings.HasPrefix(data, mount.Destination+"/")) &&
			len(mount.Destination) > len(found) {
			found, holder = mount.Destination, mount.Name
		}
	}
	if found == "" {
		return "", fmt.Errorf("the data of %s isn't in a volume", service)
	}
	if volume != "" && holder != volume {
		return "", fmt.Errorf("%s doesn't keep its data in the volume %s anymore", service, volume)
	}
	return found, nil
}

// database finds a service's server. With a volume, its data has to be in that one.
func (a *agent) database(ctx context.Context, service, volume string) (*database, error) {
	info, err := a.service(ctx, service)
	if err != nil {
		return nil, err
	}

	db := &database{container: info, user: info.env("POSTGRES_USER"), password: info.env("POSTGRES_PASSWORD")}
	if db.user == "" {
		db.user = "postgres"
	}

	answer, err := a.query(ctx, db, "select current_setting('server_version_num'), current_setting('data_directory')")
	if err != nil {
		return nil, err
	}
	number, data, _ := strings.Cut(answer, "|")
	if major, _ := strconv.Atoi(number); major < 130000 {
		return nil, errors.New("backups need Postgres 13 or newer")
	}

	owner, err := a.docker.run(ctx, nil, "exec", info.ID, "stat", "-c", "%u:%g", data+"/PG_VERSION")
	if err != nil {
		return nil, err
	}
	mount, err := dataMount(info, service, data, volume)
	if err != nil {
		return nil, err
	}
	db.source = Source{Image: a.imageReference(ctx, info), Mount: mount, Data: data, Owner: strings.TrimSpace(owner)}
	return db, nil
}

// imageReference names the exact image, so a tag like `latest` can't restore into another version.
func (a *agent) imageReference(ctx context.Context, info containerInfo) string {
	digest, err := a.docker.run(ctx, nil, "image", "inspect", "--format",
		"{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}", info.Image)
	if digest = strings.TrimSpace(digest); err == nil && digest != "" {
		return digest
	}
	return info.Config.Image
}

func (a *agent) query(ctx context.Context, db *database, sql string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	output, err := a.docker.run(ctx, map[string]string{"PGPASSWORD": db.password},
		"exec", "--env", "PGPASSWORD", db.container.ID,
		"psql", "--username", db.user, "--dbname", "postgres", "--no-psqlrc", "-v", "ON_ERROR_STOP=1", "-Atqc", sql)
	return strings.TrimSpace(output), err
}

// walg runs a WAL-G command that only needs the bucket.
func (a *agent) walg(ctx context.Context, id string, storage Storage, args ...string) (string, error) {
	return a.docker.start(ctx, helper{
		name: "clowder-backup-" + id, entrypoint: "wal-g", env: storage.walgEnv(), logged: args[0] == "delete",
	}, args...)
}

// beside runs the helper on the database's network, where Postgres allows replication from
// localhost, with the database's volumes to read.
func (h *helper) beside(db *database) {
	h.network, h.volumesFrom = "container:"+db.container.ID, db.container.ID
	h.env["PGHOST"], h.env["PGUSER"], h.env["PGPASSWORD"] = "127.0.0.1", db.user, db.password
	h.env["PGDATABASE"] = "postgres"
}

func slotName(backupID string) string {
	return "clowder_" + strings.ReplaceAll(backupID, "-", "")
}

func receiverName(backupID string) string { return "clowder-wal-" + backupID }

// ensureReceiver keeps one container streaming the database's log to the bucket. Its replication
// slot makes Postgres hold on to whatever hasn't been uploaded, across restarts of either side.
func (a *agent) ensureReceiver(ctx context.Context, backup Backup, db *database) error {
	// A backup and the archiving between backups may both find it missing.
	lock := a.receiverLock(backup.ID)
	lock.Lock()
	defer lock.Unlock()

	name := receiverName(backup.ID)
	env := backup.Storage.walgEnv()
	env["WALG_SLOTNAME"] = slotName(backup.ID)
	h := helper{name: name, entrypoint: "wal-g", env: env, create: true}
	h.beside(db)

	settings, err := json.Marshal([]any{h.network, h.env, a.docker.image})
	if err != nil {
		return err
	}
	sum := sha256.Sum256(settings)
	h.labels = map[string]string{
		labelBackup:  backup.ID,
		labelService: backup.Service,
		labelConfig:  hex.EncodeToString(sum[:]),
	}

	current, inspectErr := a.docker.inspect(ctx, name)
	if inspectErr == nil && current.State.Running && current.Config.Labels[labelConfig] == h.labels[labelConfig] &&
		a.store.backup(backup.ID).ChainStart != nil {
		return nil
	}

	if err := a.checkSystem(ctx, backup, db); err != nil {
		return err
	}

	status, err := a.query(ctx, db, fmt.Sprintf(
		"select coalesce(wal_status, 'reserved') from pg_replication_slots where slot_name = '%s'", slotName(backup.ID)))
	if err != nil {
		return err
	}
	if status == "lost" {
		a.docker.remove(name)
		if err := a.dropSlot(ctx, backup.ID, db); err != nil {
			return err
		}
		status = ""
	}
	// Before there's a slot too, so that one is always found and dropped when it's no longer needed.
	h.volumesFrom = ""
	if _, err := a.docker.start(ctx, h, "wal-receive"); err != nil {
		return err
	}
	// Before there's a slot, or Postgres could keep its log until the disk is full.
	limit, err := a.query(ctx, db, "show max_slot_wal_keep_size")
	if err != nil {
		return err
	}
	// The limit is for the whole server, so it's left alone when another replica could lose its slot.
	others, err := a.query(ctx, db, fmt.Sprintf(
		"select count(*) from pg_replication_slots where slot_name <> '%s'", slotName(backup.ID)))
	if err != nil {
		return err
	}
	if limit == "-1" && others == "0" {
		if _, err := a.query(ctx, db, "alter system set max_slot_wal_keep_size = '"+maxKeptWAL+"'"); err != nil {
			return err
		}
		if _, err := a.query(ctx, db, "select pg_reload_conf()"); err != nil {
			return err
		}
	}
	if status == "" {
		if _, err := a.query(ctx, db, fmt.Sprintf(
			"select pg_create_physical_replication_slot('%s', true)", slotName(backup.ID))); err != nil {
			return err
		}
	}
	// A slot from before the agent lost its state may have a gap in its log too.
	if status == "" || a.store.backup(backup.ID).ChainStart == nil {
		now := time.Now().UTC()
		if err := a.store.updateBackup(backup.ID, func(state *BackupState) {
			// No backup reaches past the gap, so the log is only of use from the next one on.
			state.NeedsBackup = true
			state.ChainStart, state.PITRFrom, state.PITRTo = &now, nil, nil
		}); err != nil {
			return err
		}
	}

	_, err = a.docker.run(ctx, nil, "start", name)
	return err
}

// checkSystem makes sure the database is still the one the bucket has: a new one under the same name
// starts its log from the beginning, over the old one's.
func (a *agent) checkSystem(ctx context.Context, backup Backup, db *database) error {
	system, err := a.query(ctx, db, "select system_identifier from pg_control_system()")
	if err != nil {
		return err
	}
	stored := a.store.backup(backup.ID).System
	if stored == system {
		return nil
	}
	// The state is gone after a while without backups, but what's in the bucket isn't.
	known := cmp.Or(stored, backup.System, system)
	if err := a.store.updateBackup(backup.ID, func(state *BackupState) {
		if known == system {
			state.System = system
		} else {
			state.Replaced = true
		}
	}); err != nil || known == system {
		return err
	}
	return fmt.Errorf("%s has a new database, so its backups start over", backup.Service)
}

func (a *agent) dropSlot(ctx context.Context, backupID string, db *database) error {
	_, err := a.query(ctx, db, fmt.Sprintf(
		"select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name = '%s' and not active", slotName(backupID)))
	return err
}

// stopReceiver also drops the slot, or Postgres would keep its log for nobody.
func (a *agent) stopReceiver(ctx context.Context, backupID, service string) error {
	lock := a.receiverLock(backupID)
	lock.Lock()
	defer lock.Unlock()

	// Its container stays until the slot is gone, so the agent finds what it still has to drop.
	name := receiverName(backupID)
	if _, err := a.docker.run(ctx, nil, "stop", "-t", "1", name); err != nil {
		return err
	}
	found, err := a.docker.containers(ctx, labelUncloudService+"="+service, true)
	if err != nil {
		return err
	}
	if len(found) == 0 {
		// The database was deleted, and its slot with it.
		a.docker.remove(name)
		return nil
	}
	db, err := a.database(ctx, service, "")
	if err != nil {
		return err
	}
	// Postgres notices the closed connection a moment later.
	for range 20 {
		if err = a.dropSlot(ctx, backupID, db); err != nil {
			return err
		}
		left, err := a.query(ctx, db, fmt.Sprintf(
			"select count(*) from pg_replication_slots where slot_name = '%s'", slotName(backupID)))
		if err != nil {
			return err
		}
		if left == "0" {
			a.docker.remove(name)
			return nil
		}
		if err := sleep(ctx, time.Second); err != nil {
			return err
		}
	}
	return errors.New("the replication slot is still in use")
}

// finishSegment ends the current 16 MB piece of log, since only whole pieces are uploaded, and
// returns the position the bucket has to reach. Postgres skips it when nothing was written.
func (a *agent) finishSegment(ctx context.Context, db *database) (string, error) {
	return a.query(ctx, db, "select pg_switch_wal()")
}

// archived says whether everything before position is in the bucket: WAL-G only moves its slot
// forward after an upload.
func (a *agent) archived(ctx context.Context, backupID string, db *database, position string) (bool, error) {
	answer, err := a.query(ctx, db, fmt.Sprintf(
		"select coalesce(restart_lsn >= '%s'::pg_lsn, false) from pg_replication_slots where slot_name = '%s'",
		position, slotName(backupID)))
	return answer == "t", err
}

func (a *agent) waitArchived(ctx context.Context, backup Backup, db *database) error {
	position, err := a.finishSegment(ctx, db)
	if err != nil {
		return err
	}
	for deadline := time.Now().Add(archiveTimeout); time.Now().Before(deadline); {
		done, err := a.archived(ctx, backup.ID, db, position)
		if err != nil || done {
			return err
		}
		if err := a.ensureReceiver(ctx, backup, db); err != nil {
			return err
		}
		if err := sleep(ctx, 2*time.Second); err != nil {
			return err
		}
	}
	return fmt.Errorf("the write-ahead log didn't reach the bucket: %s", a.docker.logs(ctx, receiverName(backup.ID), 3))
}

// archive keeps the log of a point-in-time backup flowing and records how far it got.
func (a *agent) archive(ctx context.Context, backup Backup) error {
	db, err := a.database(ctx, backup.Service, backup.Volume)
	if err != nil {
		return err
	}
	if err := a.ensureReceiver(ctx, backup, db); err != nil {
		return err
	}

	if pending, found := a.pendingPosition(backup.ID); found {
		done, err := a.archived(ctx, backup.ID, db, pending.position)
		if err != nil {
			return err
		}
		if !done {
			if time.Since(pending.at) > archiveTimeout {
				return fmt.Errorf("the write-ahead log isn't reaching the bucket: %s", a.docker.logs(ctx, receiverName(backup.ID), 3))
			}
			return nil
		}
		if err := a.store.updateBackup(backup.ID, func(state *BackupState) {
			state.PITRTo = &pending.at
			state.PITRFrom = recoverableFrom(*state)
		}); err != nil {
			return err
		}
		a.clearPending(backup.ID)
		return nil
	}

	at := time.Now().UTC()
	position, err := a.finishSegment(ctx, db)
	if err != nil {
		return err
	}
	a.setPending(backup.ID, position, at)
	return nil
}

// recoverableFrom is the end of the first backup since the log has been archived without a gap.
func recoverableFrom(state BackupState) *time.Time {
	for _, run := range state.Runs {
		if run.Status == statusCompleted && !run.Expired && state.ChainStart != nil &&
			!run.StartedAt.Before(*state.ChainStart) {
			return run.FinishedAt
		}
	}
	return nil
}

type walgBackup struct {
	Name       string    `json:"backup_name"`
	FinishTime time.Time `json:"finish_time"`
	Compressed int64     `json:"compressed_size"`
}

func (a *agent) walgBackups(ctx context.Context, id string, storage Storage) ([]walgBackup, error) {
	output, err := a.walg(ctx, id, storage, "backup-list", "--detail", "--json")
	if err != nil {
		return nil, err
	}
	var backups []walgBackup
	// WAL-G prints nothing but a log line when there are none.
	if start := strings.Index(output, "["); start >= 0 {
		err = json.Unmarshal([]byte(output[start:]), &backups)
	}
	return backups, err
}

func (a *agent) backupPostgres(ctx context.Context, backup Backup, state BackupState, run *Run) error {
	db, err := a.database(ctx, backup.Service, backup.Volume)
	if err != nil {
		return err
	}
	run.Source = &db.source
	if err := a.ensureReceiver(ctx, backup, db); err != nil {
		return err
	}
	// The first backup starts the log itself, and must count as made after the log began.
	run.StartedAt = time.Now().UTC()
	if !backup.PITR {
		// A backup is only usable with the log written while it ran, so it's archived meanwhile.
		defer func() {
			if err := a.stopReceiver(context.WithoutCancel(ctx), backup.ID, backup.Service); err != nil {
				a.log("Stopping the log of %s failed: %v", backup.Service, err)
			}
			_ = a.store.updateBackup(backup.ID, func(state *BackupState) { state.ChainStart = nil })
		}()
	}

	run.Kind = "full"
	args := []string{"backup-push", db.source.Data, "--full"}
	for _, earlier := range state.Runs {
		if earlier.Kind == "full" && earlier.Status == statusCompleted && !earlier.Expired &&
			time.Since(earlier.StartedAt) < fullEvery {
			run.Kind, args = "delta", args[:2]
		}
	}

	storage := backup.Storage
	h := helper{name: "clowder-backup-" + backup.ID, entrypoint: "wal-g", env: storage.walgEnv(), logged: true}
	h.beside(db)
	h.env["WALG_DELTA_MAX_STEPS"] = "1000"
	if _, err := a.docker.start(ctx, h, args...); err != nil {
		return err
	}
	if log := logOf(ctx); log != nil {
		log.printf("Waiting for the write-ahead log to reach the bucket")
	}
	if err := a.waitArchived(ctx, backup, db); err != nil {
		return err
	}
	if start := a.store.backup(backup.ID).ChainStart; start == nil || start.After(run.StartedAt) {
		return errors.New("Postgres dropped part of its write-ahead log before it reached the bucket, so this backup can't be restored")
	}

	backups, err := a.walgBackups(ctx, backup.ID, storage)
	if err != nil {
		return err
	}
	if len(backups) == 0 {
		return errors.New("WAL-G saved no backup")
	}
	latest := backups[0]
	for _, candidate := range backups {
		if candidate.FinishTime.After(latest.FinishTime) {
			latest = candidate
		}
	}
	run.Snapshot, run.AddedBytes = latest.Name, latest.Compressed
	run.System = a.store.backup(backup.ID).System
	return nil
}

func (a *agent) expirePostgres(ctx context.Context, backup Backup) (map[string]bool, int64, error) {
	before := time.Now().UTC().AddDate(0, 0, -backup.Keep.Days)
	backups, err := a.walgBackups(ctx, backup.ID, backup.Storage)
	if err != nil {
		return nil, 0, err
	}
	latest := time.Time{}
	for _, found := range backups {
		if found.FinishTime.After(latest) {
			latest = found.FinishTime
		}
	}
	// WAL-G deletes nothing unless a backup is left after that time.
	if before.After(latest) {
		before = latest
	}
	old := false
	for _, found := range backups {
		old = old || found.FinishTime.Before(before)
	}
	if old {
		// Keeps the full backup the oldest one still wanted builds on.
		if _, err := a.walg(ctx, backup.ID, backup.Storage, "delete", "before", "FIND_FULL",
			before.Format(time.RFC3339), "--confirm"); err != nil {
			return nil, 0, err
		}
		if backups, err = a.walgBackups(ctx, backup.ID, backup.Storage); err != nil {
			return nil, 0, err
		}
	}
	kept := map[string]bool{}
	for _, found := range backups {
		kept[found.Name] = true
	}

	output, err := a.walg(ctx, backup.ID, backup.Storage, "st", "ls", "-r")
	return kept, storedBytes(output), err
}

// storedBytes adds up the size column of `wal-g st ls`.
func storedBytes(listing string) int64 {
	var total int64
	for line := range strings.Lines(listing) {
		if fields := strings.Fields(line); len(fields) > 2 && fields[0] == "obj" {
			size, _ := strconv.ParseInt(fields[1], 10, 64)
			total += size
		}
	}
	return total
}
