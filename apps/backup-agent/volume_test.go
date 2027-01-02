package main

import "testing"

func TestDatabaseServer(t *testing.T) {
	for processes, want := range map[string]bool{
		"PID   COMMAND\n  12  postgres\n  40  postgres: checkpointer":   true,
		"PID COMMAND\n12 /usr/lib/postgresql/18/bin/postgres -D /data":  true,
		"PID COMMAND\n1 tini\n12 redis-server *:6379":                   true,
		"PID COMMAND\n12 /usr/bin/java -Xmx1g org.elasticsearch.server": true,
		"PID COMMAND\n12 mysqld --datadir=/data":                        true,
		"PID COMMAND\n12 node /usr/src/app/redisinsight/api/main":       false,
		"PID COMMAND\n12 /bin/postgres_exporter":                        false,
		"PID COMMAND\n12 python3 /pgadmin4/run.py":                      false,
		"PID COMMAND\n12 sh -c pg_dump postgres > /data/dump":           false,
	} {
		if got := databaseServer.MatchString(processes); got != want {
			t.Errorf("%q: got %v, want %v", processes, got, want)
		}
	}
}
