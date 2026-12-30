package httpapi

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"slices"
	"sync"
)

// dockerAuthVariable is read by Docker's client library every time it pulls an image. Registries
// it doesn't name still use the login saved in the Docker configuration file.
const dockerAuthVariable = "DOCKER_AUTH_CONFIG"

type registryAuth struct {
	// Auth is the base64-encoded "username:password".
	Auth string `json:"auth"`
}

// registryConfig has the format of DOCKER_AUTH_CONFIG. Docker ignores the variable altogether when
// it holds an unknown field or an empty login.
type registryConfig struct {
	Auths map[string]registryAuth `json:"auths"`
}

func parseRegistryConfig(encoded string) (registryConfig, error) {
	if encoded == "" {
		return registryConfig{}, nil
	}
	content, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return registryConfig{}, errors.New("X-Registry-Config must be base64-encoded")
	}
	var config registryConfig
	decoder := json.NewDecoder(bytes.NewReader(content))
	decoder.DisallowUnknownFields()
	// The decoder's own errors may quote the content, which holds passwords.
	if err := decoder.Decode(&config); err != nil {
		return registryConfig{}, errors.New("X-Registry-Config must hold {\"auths\": {...}}")
	}
	for registry, login := range config.Auths {
		decoded, err := base64.StdEncoding.DecodeString(login.Auth)
		if registry == "" || err != nil || !bytes.Contains(decoded, []byte{':'}) {
			return registryConfig{}, errors.New("X-Registry-Config has an invalid login")
		}
	}
	return config, nil
}

// registryLogins lends the logins of running deployments to Docker's client library, which only
// takes them from the environment. Nothing is written to disk. A cluster belongs to one
// organization, so deployments running side by side may see each other's logins.
type registryLogins struct {
	mu     sync.Mutex
	active []*registryConfig
	// inherited is what the sidecar was started with, kept for the registries no deployment names.
	inherited *string
}

// use makes the logins available until the returned function is called. Of two logins for one
// registry, the latest deployment's wins.
func (l *registryLogins) use(config registryConfig) (release func()) {
	if len(config.Auths) == 0 {
		return func() {}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.active) == 0 {
		l.inherited = nil
		if value, set := os.LookupEnv(dockerAuthVariable); set {
			l.inherited = &value
		}
	}
	entry := &config
	l.active = append(l.active, entry)
	l.export()

	return sync.OnceFunc(func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		l.active = slices.DeleteFunc(l.active, func(other *registryConfig) bool { return other == entry })
		l.export()
	})
}

func (l *registryLogins) export() {
	merged := registryConfig{Auths: map[string]registryAuth{}}
	if l.inherited != nil {
		if len(l.active) == 0 {
			_ = os.Setenv(dockerAuthVariable, *l.inherited)
			return
		}
		// Docker ignores one it can't read too.
		var inherited registryConfig
		if json.Unmarshal([]byte(*l.inherited), &inherited) == nil {
			maps.Copy(merged.Auths, inherited.Auths)
		}
	}
	if len(l.active) == 0 {
		_ = os.Unsetenv(dockerAuthVariable)
		return
	}
	for _, config := range l.active {
		maps.Copy(merged.Auths, config.Auths)
	}
	// Marshalling a map of strings can't fail.
	value, _ := json.Marshal(merged)
	_ = os.Setenv(dockerAuthVariable, string(value))
}
