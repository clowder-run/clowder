package main

import (
	"compress/gzip"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func at(value string) time.Time {
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		panic(err)
	}
	return parsed
}

func TestLastOccurrence(t *testing.T) {
	daily := Schedule{Cron: "0 3 * * *", TimeZone: "Europe/Bucharest"}
	weekly := Schedule{Cron: "0 3 * * 0", TimeZone: "UTC"}
	utc := func(cron string) Schedule { return Schedule{Cron: cron, TimeZone: "UTC"} }

	for name, test := range map[string]struct {
		schedule Schedule
		now      string
		want     string
	}{
		"earlier today":              {daily, "2026-12-23T01:00:00Z", "2026-12-23T01:00:00Z"},
		"not yet today":              {daily, "2026-12-23T00:59:59Z", "2026-12-22T01:00:00Z"},
		"keeps local time in summer": {daily, "2026-07-01T12:00:00Z", "2026-07-01T00:00:00Z"},
		"last Sunday":                {weekly, "2026-12-23T12:00:00Z", "2026-12-20T03:00:00Z"},
		"Sunday before the hour":     {weekly, "2026-12-20T02:00:00Z", "2026-12-13T03:00:00Z"},
		"Sunday as 7":                {utc("0 3 * * 7"), "2026-12-23T12:00:00Z", "2026-12-20T03:00:00Z"},
		"every six hours":            {utc("30 */6 * * *"), "2026-12-23T12:29:00Z", "2026-12-23T06:30:00Z"},
		"work hours":                 {utc("0 9-17/4,22 * * 1-5"), "2026-12-21T08:00:00Z", "2026-12-18T22:00:00Z"},
		"first of the month":         {utc("0 0 1 * *"), "2026-12-23T12:00:00Z", "2026-12-01T00:00:00Z"},
		"the 1st or a Monday":        {utc("0 0 1 * 1"), "2026-12-23T12:00:00Z", "2026-12-21T00:00:00Z"},
		// Lord Howe's clock skips from 2:00 to 2:30, so 2:20 runs at 2:50, after 2:40.
		"a half-hour clock change": {Schedule{Cron: "20,40 2 * * *", TimeZone: "Australia/Lord_Howe"}, "2026-10-03T15:55:00Z", "2026-10-03T15:50:00Z"},
		"a leap day":               {utc("0 0 29 2 *"), "2026-12-23T12:00:00Z", "2024-02-29T00:00:00Z"},
	} {
		got, err := test.schedule.lastOccurrence(at(test.now))
		if err != nil || !got.Equal(at(test.want)) {
			t.Errorf("%s: got %v, %v, want %s", name, got.UTC(), err, test.want)
		}
	}

	for _, cron := range []string{"", "* * * *", "60 * * * *", "5-1 * * * *", "*/0 * * * *", "a * * * *", "0 0 31 2 *", "0 0 0 * *"} {
		if got, err := utc(cron).lastOccurrence(at("2026-12-23T12:00:00Z")); err == nil {
			t.Errorf("%q must fail, got %v", cron, got)
		}
	}
	if _, err := (Schedule{Cron: "0 3 * * *", TimeZone: "Nowhere"}).lastOccurrence(time.Now()); err == nil {
		t.Error("an unknown time zone must fail")
	}
}

func TestStatusBeforeAnyState(t *testing.T) {
	state, err := readState(t.TempDir())
	if err != nil || state.Backups == nil || state.Restores == nil {
		t.Errorf("got %+v, %v, want empty maps", state, err)
	}
}

func TestNextBackup(t *testing.T) {
	backup := Backup{Schedule: Schedule{Cron: "0 3 * * *", TimeZone: "Europe/Bucharest"}}
	if got := nextBackup(backup, BackupState{Runs: []Run{{Status: statusFailed}}}); !got.IsZero() {
		t.Errorf("got %v before the first backup", got)
	}
	state := BackupState{Runs: []Run{
		{Status: statusCompleted, StartedAt: at("2026-12-20T01:00:03Z")},
		{Status: statusFailed, StartedAt: at("2026-12-23T01:00:03Z")},
	}}
	if got := nextBackup(backup, state); !got.Equal(at("2026-12-21T01:00:00Z")) {
		t.Errorf("got %v, want the day after the last good one", got)
	}
}

func TestDue(t *testing.T) {
	backup := Backup{Schedule: Schedule{Cron: "0 3 * * *", TimeZone: "UTC"}}
	now := at("2026-12-23T12:00:00Z")
	run := func(status, started string) Run {
		finished := at(started).Add(time.Minute)
		return Run{Status: status, StartedAt: at(started), FinishedAt: &finished}
	}
	interrupted := run(statusFailed, "2026-12-23T11:58:00Z")
	interrupted.Interrupted = true
	yesterday := run(statusCompleted, "2026-12-22T03:00:00Z")

	for name, test := range map[string]struct {
		request string
		state   BackupState
		trigger string
		start   bool
	}{
		"the first one doesn't wait":       {"", BackupState{}, "schedule", true},
		"done since the schedule":          {"", BackupState{Runs: []Run{run(statusCompleted, "2026-12-23T03:00:00Z")}}, "", false},
		"missed while the machine was off": {"", BackupState{Runs: []Run{yesterday}}, "schedule", true},
		"failed a moment ago":              {"", BackupState{Runs: []Run{yesterday, run(statusFailed, "2026-12-23T11:30:00Z")}}, "schedule", false},
		"failed an hour ago":               {"", BackupState{Runs: []Run{yesterday, run(statusFailed, "2026-12-23T10:30:00Z")}}, "schedule", true},
		"failed before this occurrence":    {"", BackupState{Runs: []Run{run(statusFailed, "2026-12-23T02:59:00Z")}}, "schedule", true},
		"stopped by someone":               {"", BackupState{Runs: []Run{yesterday, run(statusStopped, "2026-12-23T03:00:00Z")}}, "", false},
		"interrupted by a restart":         {"", BackupState{Runs: []Run{yesterday, interrupted}}, "schedule", true},
		"asked for":                        {"b", BackupState{Request: "a", Runs: []Run{run(statusCompleted, "2026-12-23T03:00:00Z")}}, "manual", true},
		"already asked for":                {"b", BackupState{Request: "b", Runs: []Run{run(statusCompleted, "2026-12-23T03:00:00Z")}}, "", false},
		"the log has a gap":                {"", BackupState{NeedsBackup: true, Runs: []Run{run(statusCompleted, "2026-12-23T03:00:00Z")}}, "schedule", true},
	} {
		backup.Request = test.request
		trigger, start, err := due(backup, test.state, now)
		if err != nil || start != test.start || (start && trigger != test.trigger) {
			t.Errorf("%s: got %q, %v, %v", name, trigger, start, err)
		}
	}
}

func TestRecoverableFrom(t *testing.T) {
	started, finished := at("2026-12-22T03:00:00Z"), at("2026-12-22T03:01:00Z")
	state := BackupState{Runs: []Run{{Status: statusCompleted, StartedAt: started, FinishedAt: &finished}}}

	if recoverableFrom(state) != nil {
		t.Error("nothing is recoverable without archived log")
	}
	before := started.Add(-time.Minute)
	state.ChainStart = &before
	if got := recoverableFrom(state); got == nil || !got.Equal(finished) {
		t.Errorf("got %v, want the end of the backup", got)
	}
	state.ChainStart = &finished
	if recoverableFrom(state) != nil {
		t.Error("a backup from before a gap can't reach past it")
	}
}

func TestStoredBytes(t *testing.T) {
	listing := "type size    last modified                           name\n" +
		"dir  0       2026-12-23 04:37:53.1 +0000 UTC wal_005/\n" +
		"obj  499     2026-12-23 04:37:53.1 +0000 UTC basebackups_005/a.json\n" +
		"obj  4395532 2026-12-23 04:37:52.7 +0000 UTC basebackups_005/b.tar.zst\n"
	if got := storedBytes(listing); got != 4396031 {
		t.Errorf("got %d", got)
	}
}

func TestReachable(t *testing.T) {
	server := httptest.NewServer(http.NotFoundHandler())
	storage := Storage{Endpoint: server.URL}
	if err := storage.reachable(t.Context()); err != nil {
		t.Errorf("any answer means it's there: %v", err)
	}
	server.Close()
	if err := storage.reachable(t.Context()); err == nil || !strings.Contains(err.Error(), "couldn't reach the bucket") {
		t.Errorf("got %v", err)
	}
}

func TestLastLines(t *testing.T) {
	output := "INFO: 2026/12/23 05:02:00.983248 Started backup\n" +
		"WARNING: 2026/12/23 05:02:00.983600 archive_mode is not enabled.\n" +
		"ERROR: 2026/12/23 05:02:01.000000 no such bucket\n\n"
	if got := lastLines(output, 3); got != "no such bucket" {
		t.Errorf("got %q", got)
	}
	server := "2026-12-23 04:42:21.872 UTC [736] FATAL:  recovery ended before configured recovery target was reached\n"
	if got := lastLines(server, 3); got != "FATAL:  "+endedBeforeTarget {
		t.Errorf("got %q", got)
	}
	restic := "{\"message_type\":\"exit_error\",\"code\":1,\"message\":\"unable to save snapshot\"}\n"
	if got := lastLines(restic, 3); got != "ERROR: unable to save snapshot" {
		t.Errorf("got %q", got)
	}
}

func TestTrimRuns(t *testing.T) {
	runs := []Run{{Status: statusCompleted}, {Status: statusCompleted, Expired: true}, {Status: statusFailed}}
	for range maxRuns {
		runs = append(runs, Run{Status: statusFailed})
	}
	if got := trimRuns(runs); len(got) != maxRuns+1 || got[0].Status != statusCompleted {
		t.Errorf("kept %d runs, want the backup that still exists and the latest %d", len(got), maxRuns)
	}
	if got := trimRuns(runs[:3]); len(got) != 3 {
		t.Errorf("kept %d of 3 runs", len(got))
	}
}

func TestReadable(t *testing.T) {
	for line, want := range map[string]string{
		"INFO: 2026/12/23 05:02:00.983248 Uploading part 1":                                                                      "Uploading part 1",
		"ERROR: 2026/12/23 05:02:00.983248 no such bucket":                                                                       "ERROR: no such bucket",
		`{"message_type":"status","percent_done":0.5,"total_files":4,"files_done":2,"total_bytes":3000000,"bytes_done":1500000}`: "50%: 2 of 4 files, 1.5 MB of 3.0 MB",
		`{"message_type":"error","error":{"message":"permission denied"},"item":"/data/a"}`:                                      "ERROR: /data/a: permission denied",
		"applying policy": "applying policy",
	} {
		if got := readable(line); got != want {
			t.Errorf("got %q, want %q", got, want)
		}
	}
}

func TestPrintLog(t *testing.T) {
	dir := t.TempDir()
	log, err := openLog(dir, "backup", "run")
	if err != nil {
		t.Fatal(err)
	}
	for range maxLogBytes / 100 {
		log.printf("%s", strings.Repeat("x", 100))
	}
	log.printf("the end")
	log.file.Close()

	var output strings.Builder
	if err := printLog(&output, dir, "backup", "run"); err != nil {
		t.Fatal(err)
	}
	first, _, _ := strings.Cut(output.String(), "\n")
	if output.Len() > maxLogBytes || !strings.HasPrefix(first, "20") || !strings.HasSuffix(output.String(), "the end\n") {
		t.Errorf("got %d bytes starting with %q", output.Len(), first)
	}
	if err := printLog(&output, dir, "backup", "other"); err == nil {
		t.Error("a log that isn't there must fail")
	}
}

func TestSegmentAfter(t *testing.T) {
	listing := "obj 9 2026 wal_005/000000010000000000000004.zst\nobj 9 2026 wal_005/000000010000000000000006.zst\n" +
		"obj 9 2026 wal_005/000000020000000000000009.zst\n"
	for missing, want := range map[string]string{
		"000000010000000000000005": "000000010000000000000006",
		"000000010000000000000007": "",
		"00000002.history":         "",
	} {
		if got := segmentAfter(listing, missing); got != want {
			t.Errorf("after %s: got %q, want %q", missing, got, want)
		}
	}
}

func TestCompleteSince(t *testing.T) {
	state := BackupState{Runs: []Run{
		{Status: statusCompleted, StartedAt: at("2026-12-10T03:00:00Z")},
		{Status: statusCompleted, StartedAt: at("2026-12-23T03:00:00Z"), Error: "files are missing"},
	}}
	if !completeSince(state, at("2026-12-01T00:00:00Z")) || completeSince(state, at("2026-12-20T00:00:00Z")) {
		t.Error("only a complete backup inside the days that are kept counts")
	}
}

func TestStatusFits(t *testing.T) {
	dir := t.TempDir()
	runs := make([]Run, 20_000)
	for i := range runs {
		runs[i] = Run{ID: rand.Text(), Status: statusCompleted, Snapshot: rand.Text() + rand.Text(), StartedAt: time.Now()}
	}
	if err := writeJSON(filepath.Join(dir, "state.json"), State{Backups: map[string]BackupState{"a": {Runs: runs}}}); err != nil {
		t.Fatal(err)
	}
	var output strings.Builder
	if err := status(&output, dir, ""); err != nil {
		t.Fatal(err)
	}
	if output.Len() > maxStatus || output.Len() == 0 {
		t.Errorf("got %d bytes", output.Len())
	}
}

func TestInterruptedManualBackupRunsAgain(t *testing.T) {
	dir := t.TempDir()
	if err := writeJSON(filepath.Join(dir, "state.json"), State{Backups: map[string]BackupState{
		"a": {Request: "asked", Runs: []Run{{Status: statusRunning, Trigger: "manual"}}},
	}}); err != nil {
		t.Fatal(err)
	}
	store, err := openStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	backup := Backup{Request: "asked", Schedule: Schedule{Cron: "0 3 * * *", TimeZone: "UTC"}}
	if trigger, start, _ := due(backup, store.backup("a"), time.Now()); !start || trigger != "manual" {
		t.Errorf("got %q, %v", trigger, start)
	}
}

func TestLetGo(t *testing.T) {
	store, err := openStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	daily := Schedule{Cron: "0 3 * * *", TimeZone: "UTC"}
	set := at("2026-12-01T00:00:00Z")
	if err := store.adopt(Plan{Backups: []Backup{{ID: "a", Schedule: daily}}}, set); err != nil {
		t.Fatal(err)
	}
	// The same schedule in another plan was followed all along.
	if err := store.adopt(Plan{Backups: []Backup{{ID: "a", Schedule: daily, Request: "now"}}}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if since := store.backup("a").ScheduledAt; !since.Equal(set) {
		t.Errorf("scheduled since %v", since)
	}

	if err := store.adopt(Plan{Leaving: []string{"a", "never-ran"}}, time.Now()); err != nil {
		t.Fatal(err)
	}
	staleVersion := store.currentPlanVersion() - 1
	if err := store.letGo(staleVersion, func(string) bool { return false }); err != nil {
		t.Fatal(err)
	}
	if store.backup("a").Released || store.backup("never-ran").Released {
		t.Error("a stale cleanup pass must not release backups from a newer plan")
	}
	if err := store.letGo(store.currentPlanVersion(), func(id string) bool { return id == "a" }); err != nil {
		t.Fatal(err)
	}
	if store.backup("a").Released || !store.backup("never-ran").Released {
		t.Error("a busy backup was let go of, or an idle one wasn't")
	}
	if err := store.letGo(store.currentPlanVersion(), func(string) bool { return false }); err != nil {
		t.Fatal(err)
	}
	if !store.backup("a").Released {
		t.Error("it's idle now")
	}
	// Turned on again.
	if err := store.adopt(Plan{Backups: []Backup{{ID: "a", Schedule: daily}}}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if state := store.backup("a"); state.Released || state.ScheduledAt.Equal(set) {
		t.Errorf("got %+v", state)
	}
	if err := store.letGo(store.currentPlanVersion(), func(string) bool { return false }); err != nil || len(store.state.Backups) != 1 {
		t.Errorf("one in the plan stays: %v", err)
	}
	if err := store.adopt(Plan{}, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := store.letGo(store.currentPlanVersion(), func(string) bool { return false }); err != nil {
		t.Fatal(err)
	}
	if left := len(store.state.Backups); left != 0 {
		t.Errorf("%d left", left)
	}
}

func TestStatusOfOneBackup(t *testing.T) {
	dir := t.TempDir()
	set := time.Now().Add(-48 * time.Hour).UTC()
	daily := Schedule{Cron: "0 3 * * *", TimeZone: "UTC"}
	run := Run{Status: statusCompleted, StartedAt: set}
	if err := writeJSON(filepath.Join(dir, "state.json"), State{Backups: map[string]BackupState{
		"a": {Runs: []Run{run}, Schedule: daily, ScheduledAt: set}, "b": {Runs: []Run{run}},
	}}); err != nil {
		t.Fatal(err)
	}
	if err := writeJSON(planPath(dir), Plan{Backups: []Backup{{ID: "a", Schedule: daily}, {ID: "b", Schedule: daily}}}); err != nil {
		t.Fatal(err)
	}

	type answer struct {
		Next map[string]time.Time
		State
	}
	read := func(only string) (got answer) {
		var output strings.Builder
		if err := status(&output, dir, only); err != nil {
			t.Fatal(err)
		}
		packed, err := gzip.NewReader(base64.NewDecoder(base64.StdEncoding, strings.NewReader(output.String())))
		if err != nil {
			t.Fatal(err)
		}
		if err := json.NewDecoder(packed).Decode(&got); err != nil {
			t.Fatal(err)
		}
		return got
	}

	one := read("a")
	if got := one.Backups; len(got) != 1 || len(got["a"].Runs) != 1 {
		t.Errorf("got %+v", got)
	}
	// Clowder refuses a null.
	if one.Restores == nil {
		t.Error("restores is null")
	}
	// Overdue since a schedule from before this plan, but not since one the agent hasn't seen yet.
	if next := read("").Next; time.Since(next["a"]) < 20*time.Hour || time.Since(next["b"]) > time.Minute {
		t.Errorf("got %v", next)
	}
}
