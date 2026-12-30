package httpapi

import (
	"context"
	"encoding/base64"
	"net/http"
	"os"
	"strings"
	"testing"

	dockerconfig "github.com/docker/cli/cli/config"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func login(username, password string) registryAuth {
	return registryAuth{Auth: base64.StdEncoding.EncodeToString([]byte(username + ":" + password))}
}

// What Docker's client library would sign in to a registry with.
func dockerPassword(t *testing.T, registry string) string {
	t.Helper()
	config, err := dockerconfig.Load(t.TempDir())
	require.NoError(t, err)
	auth, err := config.GetAuthConfig(registry)
	require.NoError(t, err)
	return auth.Password
}

func TestRegistryLoginsLastAsLongAsTheirDeployments(t *testing.T) {
	var logins registryLogins
	releaseFirst := logins.use(registryConfig{Auths: map[string]registryAuth{
		"ghcr.io": login("robot", "old"), "quay.io": login("robot", "quay"),
	}})
	releaseSecond := logins.use(registryConfig{Auths: map[string]registryAuth{"ghcr.io": login("robot", "new:er")}})
	assert.Equal(t, "new:er", dockerPassword(t, "ghcr.io"))
	assert.Equal(t, "quay", dockerPassword(t, "quay.io"))
	assert.Empty(t, dockerPassword(t, "docker.io"))

	releaseSecond()
	releaseSecond()
	assert.Equal(t, "old", dockerPassword(t, "ghcr.io"))

	logins.use(registryConfig{})()
	assert.Equal(t, "quay", dockerPassword(t, "quay.io"))

	releaseFirst()
	_, set := os.LookupEnv(dockerAuthVariable)
	assert.False(t, set)
}

func TestRegistryLoginsKeepTheSidecarsOwn(t *testing.T) {
	own := `{"auths":{"quay.io":{"auth":"` + login("own", "own").Auth + `"},"ghcr.io":{"auth":"` + login("own", "own").Auth + `"}}}`
	t.Setenv(dockerAuthVariable, own)
	var logins registryLogins
	release := logins.use(registryConfig{Auths: map[string]registryAuth{"ghcr.io": login("robot", "saved")}})
	assert.Equal(t, "own", dockerPassword(t, "quay.io"))
	assert.Equal(t, "saved", dockerPassword(t, "ghcr.io"))

	release()
	assert.Equal(t, own, os.Getenv(dockerAuthVariable))
}

func TestDeployComposeForgetsLoginsWhenItFails(t *testing.T) {
	backend := &clientBackend{}
	_, err := backend.DeployCompose(context.Background(), ComposeDeployment{
		Content:    "services:\n  app:\n    image: nginx\n    environment:\n      TOKEN: secret://missing\n",
		Registries: registryConfig{Auths: map[string]registryAuth{"ghcr.io": login("robot", "secret")}},
	})
	require.Error(t, err)
	_, set := os.LookupEnv(dockerAuthVariable)
	assert.False(t, set)
}

func TestDeployComposeReadsRegistryLogins(t *testing.T) {
	server, backend := newTestServer(t)
	compose := `{"compose":"` + base64.StdEncoding.EncodeToString([]byte("services: {}")) + `"}`
	deploy := func(header string) *http.Response {
		request, err := http.NewRequest(http.MethodPost, "/api/v1/services/deploy/compose", strings.NewReader(compose))
		require.NoError(t, err)
		request.Header.Set("Authorization", "Bearer "+testAuthToken)
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("X-Registry-Config", header)
		response, err := server.App().Test(request)
		require.NoError(t, err)
		t.Cleanup(func() { _ = response.Body.Close() })
		return response
	}

	// Several long tokens, more than the 8 KiB of headers Fiber accepts by default.
	password := strings.Repeat("p", 12_000)
	header := base64.StdEncoding.EncodeToString([]byte(`{"auths":{"ghcr.io":{"auth":"` + login("robot", password).Auth + `"}}}`))
	assert.Equal(t, http.StatusOK, deploy(header).StatusCode)
	assert.Equal(t, login("robot", password), backend.lastComposeDeployment.Registries.Auths["ghcr.io"])

	for _, invalid := range []string{
		"not base64!",
		base64.StdEncoding.EncodeToString([]byte(`{"auths":{"ghcr.io":{"password":"secret"}}}`)),
		base64.StdEncoding.EncodeToString([]byte(`{"auths":{"ghcr.io":{"auth":""}}}`)),
	} {
		assert.Equal(t, http.StatusBadRequest, deploy(invalid).StatusCode)
	}
}
