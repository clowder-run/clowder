package main

import (
	"net/http"
	"net/http/httptest"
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
	daily := Schedule{Every: "day", At: "03:00", TimeZone: "Europe/Bucharest"}
	weekly := Schedule{Every: "week", Weekday: 0, At: "03:00", TimeZone: "UTC"}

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
	} {
		got, err := test.schedule.lastOccurrence(at(test.now))
		if err != nil || !got.Equal(at(test.want)) {
			t.Errorf("%s: got %v, %v, want %s", name, got.UTC(), err, test.want)
		}
	}

	if _, err := (Schedule{Every: "day", At: "03:00", TimeZone: "Nowhere"}).lastOccurrence(time.Now()); err == nil {
		t.Error("an unknown time zone must fail")
	}
}

func TestDue(t *testing.T) {
	backup := Backup{Schedule: Schedule{Every: "day", At: "03:00", TimeZone: "UTC"}}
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
}
