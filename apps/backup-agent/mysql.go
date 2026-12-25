package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	// dockerSocket lets a helper reach the server's own tools, which always match its version.
	dockerSocket = "/var/run/docker.sock:/var/run/docker.sock"
	// dumpFile is the name of a dump inside its restic snapshot.
	dumpFile = "dump.sql"
	// maxPacket is the largest row MySQL can have at all, on both ends.
	maxPacket = "--max-allowed-packet=1G"
	// charset keeps what older versions would squeeze into three bytes.
	charset = "--default-character-set=utf8mb4"
	// dumpMarker finds a dump in its container again.
	dumpMarker = "CLOWDER_BACKUP="
)

// mysqlScript runs one of the server's own tools as root, by MariaDB's name for it or MySQL's. The
// password never leaves the container.
const mysqlScript = `for name in MARIADB_ROOT_PASSWORD MYSQL_ROOT_PASSWORD; do
    eval "value=\${$name-} file=\${${name}_FILE-}"
    [ -z "$file" ] || value=$(cat "$file")
    [ -z "$value" ] || break
done
export MYSQL_PWD="$value"
tool=$(command -v "$1" || command -v "$2")
shift 2
exec "$tool" --user=root "$@"`

// endDumpScript ends what a dump left behind: stopping `docker exec` doesn't stop what it runs.
const endDumpScript = `for process in /proc/[0-9]*; do
    grep -qs "$1" "$process/environ" && kill "${process#/proc/}"
done
exit 0`

// healthcheckScript prints how the restored accounts get the password MariaDB's image wrote for its
// healthcheck.sh into the new data directory. The dump brings the original's.
const healthcheckScript = `file=$1/.my-healthcheck.cnf
[ -f "$file" ] || exit 0
password=$(sed -n 's/^password=//p' "$file")
for host in localhost 127.0.0.1 ::1; do
    printf "ALTER USER IF EXISTS healthcheck@'%s' IDENTIFIED BY '%s';\n" "$host" "$password"
done`

// loadScript is one session from start to end: the dump replaces root's password on the way.
const loadScript = `{ restic "$@" && docker exec "$SERVER" sh -c "$HEALTHCHECK" sh "$DATA"; } |
    docker exec -i "$SERVER" sh -c "$CLIENT" sh mariadb mysql --binary-mode ` + charset + " " + maxPacket

func mysqlTool(args ...string) []string {
	return append([]string{"sh", "-c", mysqlScript, "sh"}, args...)
}

func (a *agent) mysqlQuery(ctx context.Context, container, sql string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	output, err := a.docker.run(ctx, nil, append([]string{"exec", container},
		mysqlTool("mariadb", "mysql", "--batch", "--skip-column-names", "--execute", sql)...)...)
	return strings.TrimSpace(output), err
}

// mysql finds a service's MySQL or MariaDB, whose data has to be in the volume.
func (a *agent) mysql(ctx context.Context, service, volume string) (id, version string, source *Source, err error) {
	info, err := a.service(ctx, service)
	if err != nil {
		return "", "", nil, err
	}
	answer, err := a.mysqlQuery(ctx, info.ID,
		"select @@version, @@datadir, @@lower_case_table_names, @@innodb_page_size, @@innodb_data_file_path")
	if err != nil {
		if strings.Contains(err.Error(), "Access denied") {
			err = fmt.Errorf("%s doesn't let root in with the password in MARIADB_ROOT_PASSWORD or MYSQL_ROOT_PASSWORD", service)
		}
		return "", "", nil, err
	}
	fields := strings.Split(answer, "\t")
	if len(fields) != 5 {
		return "", "", nil, fmt.Errorf("unexpected answer from %s", service)
	}
	data := strings.TrimSuffix(fields[1], "/")
	mount, err := dataMount(info, service, data, volume)
	if err != nil {
		return "", "", nil, err
	}
	// Of what the server wrote. The directory itself may still belong to the image's user.
	owner, err := a.docker.run(ctx, nil, "exec", info.ID, "stat", "-c", "%u:%g", data+"/mysql")
	if err != nil {
		return "", "", nil, err
	}
	return info.ID, fields[0], &Source{
		Image: a.imageReference(ctx, info), Mount: mount, Data: data, Owner: strings.TrimSpace(owner),
		// Fixed when a data directory is created. With others, the original's configuration can't open it.
		Options: []string{
			"--lower-case-table-names=" + fields[2], "--innodb-page-size=" + fields[3],
			"--innodb-data-file-path=" + fields[4],
		},
	}, nil
}

func dumpArgs(version string) []string {
	args := []string{
		"mariadb-dump", "mysqldump", "--all-databases", "--single-transaction", "--quick",
		"--routines", "--events", "--triggers", "--hex-blob", "--flush-privileges", charset, maxPacket,
	}
	if strings.Contains(version, "MariaDB") {
		// The old rows of system-versioned tables. Before 10.11 it can't, and only warns.
		return append(args, "--loose-dump-history")
	}
	// A new server has no replicas, and refuses the ids unless it's set up for them.
	return append(args, "--set-gtid-purged=OFF")
}

// dumpHeader is what a dump needs to load into any new server, and the server's own tool leaves out.
func (a *agent) dumpHeader(ctx context.Context, container, version string) (string, error) {
	// The original may have tables that are only allowed without it.
	header := "SET SESSION innodb_strict_mode = OFF;"
	spaces := "innodb_tablespaces"
	if strings.HasPrefix(version, "5.7.") {
		spaces = "innodb_sys_tablespaces"
	} else if strings.Contains(version, "MariaDB") || strings.HasPrefix(version, "5.") {
		// They have no tablespaces of the user's own.
		return header, nil
	}
	created, err := a.mysqlQuery(ctx, container, fmt.Sprintf(
		"select concat('CREATE TABLESPACE `', replace(name, '`', '``'), '` ADD DATAFILE ''clowder_', space, '.ibd''', "+
			"if(zip_page_size > 0, concat(' FILE_BLOCK_SIZE = ', zip_page_size), ''), ' ENGINE = InnoDB;') "+
			"from information_schema.%s where space_type = 'General' and name <> 'mysql'", spaces))
	return header + "\n" + created, err
}

// backupMySQL streams a dump by the server's own tool into restic, which saves nothing if it fails.
func (a *agent) backupMySQL(ctx context.Context, backup Backup, run *Run) error {
	container, version, source, err := a.mysql(ctx, backup.Service, backup.Volume)
	if err != nil {
		return err
	}
	run.Source = source
	if err := a.openRepository(ctx, backup); err != nil {
		return err
	}

	header, err := a.dumpHeader(ctx, container, version)
	if err != nil {
		return err
	}

	marker := dumpMarker + backup.ID
	// One can be left from an agent that was killed.
	a.endDump(ctx, container, marker)
	output, err := a.restic(ctx, backup.ID, backup.Storage, []string{dockerSocket}, append([]string{
		"backup", "--host", resticHost, "--json", "--stdin-filename", dumpFile, "--stdin-from-command", "--",
		"docker", "exec", "--env", marker, container,
		"sh", "-c", `printf '%s\n' "$1"; shift; exec "$@"`, "sh", header,
	}, mysqlTool(dumpArgs(version)...)...)...)
	if err != nil {
		a.endDump(context.WithoutCancel(ctx), container, marker)
		return err
	}
	return run.saved(output)
}

func (a *agent) endDump(ctx context.Context, container, marker string) {
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	if _, err := a.docker.run(ctx, nil, "exec", container, "sh", "-c", endDumpScript, "sh", marker); err != nil {
		a.log("Looking for an old dump failed: %v", err)
	}
}

// restoreMySQL has the original image create a new server in the volume, and loads the dump into it.
func (a *agent) restoreMySQL(ctx context.Context, restore Restore) error {
	source := restore.Source
	if source == nil {
		return errors.New("this backup doesn't say which database server it came from")
	}

	prefix := "clowder-backup-" + restore.ID
	server := prefix + "-server"
	defer a.docker.remove(server)
	a.docker.remove(server)
	// Only until the dump brings the original's.
	password := rand.Text()
	args := append([]string{
		"run", "--detach", "--name", server, "--label", labelJob, "--network", "none",
		"--volume", restore.Volume + ":" + source.Mount,
		"--env", "MARIADB_ROOT_PASSWORD", "--env", "MYSQL_ROOT_PASSWORD", source.Image,
		"--datadir=" + source.Data, "--skip-log-bin", "--event-scheduler=OFF", maxPacket,
	}, source.Options...)
	if _, err := a.docker.run(ctx, map[string]string{
		"MARIADB_ROOT_PASSWORD": password, "MYSQL_ROOT_PASSWORD": password,
	}, args...); err != nil {
		return err
	}
	if err := a.waitMySQL(ctx, server); err != nil {
		return err
	}

	env := restore.Storage.resticEnv()
	env["SERVER"], env["DATA"] = server, source.Data
	env["CLIENT"], env["HEALTHCHECK"] = mysqlScript, healthcheckScript
	if _, err := a.docker.start(ctx, helper{
		name: prefix, entrypoint: "bash", env: env, volumes: []string{cacheVolume + ":/cache", dockerSocket},
	}, append([]string{"-euo", "pipefail", "-c", loadScript, "bash"},
		restore.Storage.resticArgs("dump", restore.Snapshot, "/"+dumpFile)...)...); err != nil {
		return err
	}
	if err := a.stopServer(ctx, server); err != nil {
		return err
	}
	// The original may run as another user than the image's.
	_, err := a.docker.start(ctx, helper{
		name: prefix, entrypoint: "chown", volumes: []string{restore.Volume + ":/data"},
	}, "-R", source.Owner, "/data")
	return err
}

func (a *agent) waitMySQL(ctx context.Context, server string) error {
	for {
		if err := sleep(ctx, time.Second); err != nil {
			return err
		}
		// The image first sets itself up with a server that has no network, and stops that one.
		if answer, err := a.mysqlQuery(ctx, server, "select @@skip_networking"); err == nil && answer == "0" {
			return nil
		}
		info, err := a.docker.inspect(ctx, server)
		if err != nil {
			return err
		}
		if !info.State.Running {
			return errors.New(a.docker.logs(ctx, server, 6))
		}
	}
}
