package httpapi

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/docker/docker/api/types/volume"
	"github.com/psviderski/uncloud/pkg/api"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestVolumeSizesExposition(t *testing.T) {
	root := t.TempDir()
	data := filepath.Join(root, "var/lib/docker/volumes/app-data/_data")
	require.NoError(t, os.MkdirAll(data, 0o755))
	require.NoError(t, os.WriteFile(filepath.Join(data, "file"), make([]byte, 8192), 0o644))

	sizes := &volumeSizes{hostRoot: root}
	list := func(context.Context) ([]api.MachineVolume, error) {
		return []api.MachineVolume{{Volume: volume.Volume{
			Name: "app-data", Driver: "local", Mountpoint: "/var/lib/docker/volumes/app-data/_data",
		}}}, nil
	}

	// The first scrape starts the measurement and has nothing to report yet.
	assert.Empty(t, sizes.exposition(t.Context(), list))

	require.Eventually(t, func() bool {
		return len(sizes.exposition(t.Context(), list)) > 0
	}, 5*time.Second, 10*time.Millisecond)
	assert.Contains(t, string(sizes.exposition(t.Context(), list)), `clowder_volume_size_bytes{volume="app-data"} `)
}

func TestVolumeSizesForgetsTheLastVolume(t *testing.T) {
	sizes := &volumeSizes{hostRoot: t.TempDir(), sizes: map[string]int64{"gone": 1}}
	volumes := func(list ...api.MachineVolume) func(context.Context) ([]api.MachineVolume, error) {
		return func(context.Context) ([]api.MachineVolume, error) { return list, nil }
	}

	// One that can't be measured keeps the last sizes.
	sizes.measure(t.Context(), volumes(api.MachineVolume{Volume: volume.Volume{
		Name: "gone", Driver: "local", Mountpoint: "/missing",
	}}))
	assert.Len(t, sizes.sizes, 1)

	sizes.measure(t.Context(), volumes())
	assert.Empty(t, sizes.sizes)
}

func TestVolumeSizesKeepsTheLastSizeOfAFailedVolume(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.Mkdir(filepath.Join(root, "ok"), 0o755))
	sizes := &volumeSizes{hostRoot: root, sizes: map[string]int64{"slow": 7}}

	sizes.measure(t.Context(), func(context.Context) ([]api.MachineVolume, error) {
		return []api.MachineVolume{
			{Volume: volume.Volume{Name: "ok", Driver: "local", Mountpoint: "/ok"}},
			{Volume: volume.Volume{Name: "slow", Driver: "local", Mountpoint: "/missing"}},
			{Volume: volume.Volume{Name: "new", Driver: "local", Mountpoint: "/missing"}},
		}, nil
	})
	assert.Contains(t, sizes.sizes, "ok")
	assert.Equal(t, int64(7), sizes.sizes["slow"])
	assert.NotContains(t, sizes.sizes, "new")
}

func TestVolumeSizesCancelsOnShutdown(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	started := make(chan struct{})
	list := func(callCtx context.Context) ([]api.MachineVolume, error) {
		close(started)
		<-callCtx.Done()
		return nil, callCtx.Err()
	}

	sizes := &volumeSizes{hostRoot: t.TempDir()}
	assert.Empty(t, sizes.exposition(ctx, list))

	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("volume measurement did not start")
	}

	cancel()
	assert.Eventually(t, func() bool {
		sizes.mu.Lock()
		defer sizes.mu.Unlock()
		return !sizes.running
	}, 5*time.Second, 10*time.Millisecond)
}

func TestDirectorySizeMissingRoot(t *testing.T) {
	_, ok := directorySize(context.Background(), filepath.Join(t.TempDir(), "missing"))
	assert.False(t, ok)
}
