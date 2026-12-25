package main

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

const (
	labelBackup  = "clowder.run/backup"
	labelService = "clowder.run/backup-service"
	labelConfig  = "clowder.run/backup-config"
	// labelJob marks containers that belong to one run and are useless after it.
	labelJob = "clowder.run/backup-job"
	// Uncloud's label on every service container.
	labelUncloudService = "uncloud.service.name"
	cacheVolume         = "clowder-backup-cache"
)

// helper is a container of the agent's own image that does one job next to a volume or database.
type helper struct {
	name        string
	entrypoint  string
	network     string
	volumes     []string
	volumesFrom string
	labels      map[string]string
	env         map[string]string
	detach      bool
	// create only makes the container, for `docker start` to run later.
	create bool
	// logged puts what it prints in the log of the run it's part of.
	logged bool
}

type docker struct {
	// self is the agent's container, whose network reaches both the internet and the cluster.
	self  string
	image string
}

var containerID = regexp.MustCompile(`/containers/([0-9a-f]{64})/`)

func newDocker(ctx context.Context) (*docker, error) {
	mounts, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return nil, err
	}
	match := containerID.FindSubmatch(mounts)
	if match == nil {
		return nil, errors.New("the backup agent has to run in a Docker container")
	}
	d := &docker{self: string(match[1])}
	info, err := d.inspect(ctx, d.self)
	if err != nil {
		return nil, err
	}
	d.image = info.Image

	// Jobs outlive an agent that was killed. The next one starts them over.
	leftovers, err := d.containers(ctx, labelJob, true)
	if err != nil {
		return nil, err
	}
	for _, id := range leftovers {
		d.remove(id)
	}
	return d, nil
}

// run executes the docker CLI. Values in env reach containers by name, never on a command line.
func (d *docker) run(ctx context.Context, env map[string]string, args ...string) (string, error) {
	return d.runLogged(ctx, nil, env, args...)
}

func (d *docker) runLogged(ctx context.Context, log *runLog, env map[string]string, args ...string) (string, error) {
	command := exec.CommandContext(ctx, "docker", args...)
	command.Env = os.Environ()
	for name, value := range env {
		command.Env = append(command.Env, name+"="+value)
	}
	var stdout, stderr bytes.Buffer
	command.Stdout, command.Stderr = &stdout, &stderr
	if log != nil {
		out, errs := &lineWriter{log: log}, &lineWriter{log: log}
		defer out.flush()
		defer errs.flush()
		command.Stdout, command.Stderr = io.MultiWriter(&stdout, out), io.MultiWriter(&stderr, errs)
	}
	err := command.Run()
	if err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		return stdout.String(), &commandError{
			// Progress on stdout would push out what went wrong.
			message: cmp.Or(lastLines(stderr.String(), 3), lastLines(stdout.String(), 3)), err: err,
		}
	}
	return stdout.String(), nil
}

type commandError struct {
	message string
	err     error
}

func (e *commandError) Error() string {
	if e.message == "" {
		return "it stopped without saying why: " + e.err.Error()
	}
	return e.message
}

func (e *commandError) Unwrap() error { return e.err }

func exitCode(err error) int {
	if exit, ok := errors.AsType[*exec.ExitError](err); ok {
		return exit.ExitCode()
	}
	return -1
}

// logPrefix is what WAL-G starts its lines with, and Postgres too.
var logPrefix = regexp.MustCompile(`^(?:(DEBUG|INFO|WARNING|ERROR|FATAL): )?\d{4}[/-]\d\d[/-]\d\d \d\d:\d\d:\d\d\.\d+ (?:UTC \[\d+\] )?`)

// lastLines is the end of a tool's output, where it says what went wrong, without the progress
// it logged on the way there.
func lastLines(text string, count int) string {
	var lines []string
	for line := range strings.Lines(text) {
		match := logPrefix.FindStringSubmatch(line)
		if match != nil {
			line = line[len(match[0]):]
		}
		line = strings.TrimSpace(line)
		if line == "" || (match != nil && match[1] != "" && match[1] != "ERROR" && match[1] != "FATAL") {
			continue
		}
		if strings.HasPrefix(line, "{") {
			line = readable(line)
		}
		lines = append(lines, line)
	}
	return strings.Join(lines[max(0, len(lines)-count):], "\n")
}

func (d *docker) start(ctx context.Context, h helper, args ...string) (string, error) {
	command := []string{"run", "--rm"}
	if h.create {
		command = []string{"create"}
	} else if h.detach {
		command = []string{"run", "--detach"}
	}
	command = append(command, "--name", h.name, "--entrypoint", h.entrypoint)
	if h.network == "" {
		h.network = "container:" + d.self
	}
	command = append(command, "--network", h.network)
	for _, volume := range h.volumes {
		command = append(command, "--volume", volume)
	}
	if h.volumesFrom != "" {
		command = append(command, "--volumes-from", h.volumesFrom+":ro")
	}
	if h.labels == nil {
		h.labels = map[string]string{labelJob: ""}
	}
	for name, value := range h.labels {
		command = append(command, "--label", name+"="+value)
	}
	for name := range h.env {
		command = append(command, "--env", name)
	}

	// One of the same name can only be left over from an agent that was killed.
	d.remove(h.name)
	var log *runLog
	if h.logged {
		log = logOf(ctx)
	}
	output, err := d.runLogged(ctx, log, h.env, append(append(command, d.image), args...)...)
	if err != nil {
		// Stopping the docker CLI leaves its container running.
		d.remove(h.name)
	}
	return output, err
}

func (d *docker) remove(name string) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	_, _ = d.run(ctx, nil, "rm", "--force", "--volumes", name)
}

type containerInfo struct {
	ID     string `json:"Id"`
	Image  string `json:"Image"`
	Config struct {
		Image  string            `json:"Image"`
		Env    []string          `json:"Env"`
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
	State struct {
		Running  bool `json:"Running"`
		ExitCode int  `json:"ExitCode"`
	} `json:"State"`
	Mounts []struct {
		Type        string `json:"Type"`
		Name        string `json:"Name"`
		Destination string `json:"Destination"`
	} `json:"Mounts"`
}

func (c containerInfo) env(name string) string {
	for _, entry := range c.Config.Env {
		if value, found := strings.CutPrefix(entry, name+"="); found {
			return value
		}
	}
	return ""
}

func (d *docker) inspect(ctx context.Context, name string) (containerInfo, error) {
	output, err := d.run(ctx, nil, "container", "inspect", name)
	if err != nil {
		return containerInfo{}, err
	}
	var found []containerInfo
	if err := json.Unmarshal([]byte(output), &found); err != nil || len(found) != 1 {
		return containerInfo{}, fmt.Errorf("unexpected answer inspecting container %s", name)
	}
	return found[0], nil
}

// containers lists the IDs of containers with a label, running ones only unless all is set.
func (d *docker) containers(ctx context.Context, label string, all bool) ([]string, error) {
	args := []string{"container", "ls", "--quiet", "--no-trunc", "--filter", "label=" + label}
	if all {
		args = append(args, "--all")
	}
	output, err := d.run(ctx, nil, args...)
	return strings.Fields(output), err
}

// logs is the end of what a container printed, without Postgres turning away our own checks on it.
func (d *docker) logs(ctx context.Context, name string, count int) string {
	output, err := exec.CommandContext(ctx, "docker", "logs", "--tail", "200", name).CombinedOutput()
	if err != nil {
		return "its container is gone"
	}
	var kept strings.Builder
	for line := range strings.Lines(string(output)) {
		if !strings.Contains(line, "FATAL:  the database system is ") {
			kept.WriteString(line)
		}
	}
	return lastLines(kept.String(), count)
}
