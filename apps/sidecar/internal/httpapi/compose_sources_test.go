package httpapi

import (
	"context"
	"errors"
	"os"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.yaml.in/yaml/v3"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestDeployComposeRejectsHostSources(t *testing.T) {
	cases := map[string]string{
		"secret environment": `
services: {app: {image: nginx}}
secrets: {tok: {environment: SIDECAR_TOKEN}}`,
		"secret file": `
services: {app: {image: nginx}}
secrets: {tok: {file: /proc/self/environ}}`,
		"secret exec driver": `
services: {app: {image: nginx}}
secrets: {tok: {driver: exec, driver_opts: {command: id}}}`,
		"secret x-command": `
services: {app: {image: nginx}}
secrets: {tok: {x-command: id}}`,
		"config environment": `
services: {app: {image: nginx}}
configs: {conf: {environment: SIDECAR_TOKEN}}`,
		"config absolute file": `
services: {app: {image: nginx}}
configs: {conf: {file: /proc/self/environ}}`,
		"config traversal file": `
services: {app: {image: nginx}}
configs: {conf: {file: ../../etc/passwd}}`,
		"config file via interpolation default": `
services: {app: {image: nginx}}
configs: {conf: {file: "${UNSET:-/etc/passwd}"}}`,
		"single-line x-caddy": `
services: {app: {image: nginx, x-caddy: /etc/passwd}}`,
		"single-line x-caddy config": `
services: {app: {image: nginx, x-caddy: {config: /etc/passwd}}}`,
		"mixed-case x-caddy Config key": `
services: {app: {image: nginx, x-caddy: {Config: /proc/self/environ}}}`,
		"uppercase x-caddy CONFIG key": `
services: {app: {image: nginx, x-caddy: {CONFIG: /proc/self/environ}}}`,
		"x-caddy single-line after interpolation": `
services: {app: {image: nginx, x-caddy: "${UNSET:+\n}/etc/passwd"}}`,
		"x-caddy single-line via COMPOSE_PROJECT_NAME": `
name: environ
services: {app: {image: nginx, x-caddy: "${COMPOSE_PROJECT_NAME:+/proc/self/}${COMPOSE_PROJECT_NAME:-a\nb}"}}`,
		"label_file": `
services: {app: {image: nginx, label_file: /etc/passwd}}`,
		"extends file": `
services: {app: {image: nginx, extends: {file: /etc/compose.yaml, service: web}}}`,
		"env_file": `
services: {app: {image: nginx, env_file: /proc/self/environ}}`,
		"env_file through a merge key": `
x-base: &base {env_file: /proc/self/environ}
services: {app: {<<: *base, image: nginx}}`,
		"env_file in a later document": `
services: {app: {image: nginx}}
---
services: {app: {env_file: /proc/self/environ}}`,
		"include": `
include: [/etc/compose.yaml]
services: {app: {image: nginx}}`,
	}
	backend := &clientBackend{}
	for name, content := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := backend.DeployCompose(context.Background(), ComposeDeployment{Content: content})
			require.ErrorContains(t, err, "load compose file:")
			assert.Equal(t, codes.InvalidArgument, status.Code(err))
		})
	}
}

func TestLoadComposeContentAllowsInlineSourcesWithoutSidecarEnvironment(t *testing.T) {
	t.Setenv("SIDECAR_TOKEN", "sidecar-token")
	project, err := loadComposeContent(context.Background(), `
x-base: &base {image: nginx}
services:
  app:
    <<: *base
    environment: [SIDECAR_TOKEN, "LEAK=${SIDECAR_TOKEN}"]
    x-caddy: |
      app.example.com {
        reverse_proxy app:80
      }
  worker:
    extends: app
configs: {conf: {content: "a: $$b"}}
`, nil)
	require.NoError(t, err)
	assert.NotContains(t, project.Environment, "SIDECAR_TOKEN")
	for _, value := range project.Services["app"].Environment {
		assert.True(t, value == nil || *value == "", "environment must not resolve from the sidecar")
	}
	assert.Equal(t, "a: $b", project.Configs["conf"].Content)
}

func TestClowderInternalComposeFilesPassSourceCheck(t *testing.T) {
	if _, err := os.Stat("../../../../internal"); errors.Is(err, os.ErrNotExist) {
		t.Skip("outside the repository checkout (sidecar image build context)")
	}
	for _, name := range []string{"caddy", "monitoring", "sidecar"} {
		content, err := os.ReadFile("../../../../internal/" + name + "/compose.yaml")
		require.NoError(t, err)
		// Their required variables are rendered by Clowder, so check the raw document.
		var document map[string]any
		require.NoError(t, yaml.Unmarshal(content, &document))
		assert.NoError(t, checkDocumentSources(document), name)
	}
}
