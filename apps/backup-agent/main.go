// Command clowder-backup runs backups on one machine of a cluster, and keeps running them while
// Clowder is down. Clowder controls it by running `apply` and `status` in its container.
package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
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
		return status(os.Stdout, dir)
	case len(args) == 2 && args[0] == "serve-wal":
		return serveWAL(ctx, args[1])
	default:
		return errors.New("usage: clowder-backup run | apply | status | serve-wal <directory>")
	}
}

// apply replaces the plan with the one on stdin. The running agent picks it up.
func apply(input io.Reader, dir string) error {
	decoder := json.NewDecoder(input)
	decoder.DisallowUnknownFields()
	var plan Plan
	if err := decoder.Decode(&plan); err != nil {
		return fmt.Errorf("read the plan: %w", err)
	}
	return writeJSON(planPath(dir), plan)
}

// status prints the state gzipped in base64: years of daily backups would outgrow what the
// sidecar returns from a command.
func status(output io.Writer, dir string) error {
	data, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		return err
	}
	var packed bytes.Buffer
	writer := gzip.NewWriter(&packed)
	if _, err := writer.Write(data); err != nil {
		return err
	}
	if err := writer.Close(); err != nil {
		return err
	}
	_, err = io.WriteString(output, base64.StdEncoding.EncodeToString(packed.Bytes()))
	return err
}
