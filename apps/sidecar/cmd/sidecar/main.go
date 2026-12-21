package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"git.irazz.lol/clowder/sidecar/internal/cluster"
	"git.irazz.lol/clowder/sidecar/internal/geoip"
	"git.irazz.lol/clowder/sidecar/internal/httpapi"
	"github.com/gofiber/fiber/v3"
	"github.com/spf13/cobra"
)

// version is Clowder's release version, injected at build time with -X main.version.
var version = "dev"

const (
	defaultConfigPath = "~/.config/uncloud/config.yaml"
	// authTokenEnv holds the bearer token required by the HTTP API. It is an
	// environment variable rather than a flag so that it does not end up in the
	// process list or in shell history.
	authTokenEnv = "SIDECAR_TOKEN"
	// minAuthTokenLength is a floor, not a policy. It only rejects tokens that
	// are obviously not randomly generated.
	minAuthTokenLength = 16
	// tlsCertEnv and tlsKeyEnv hold the PEM key pair served on --tls-listen. Like
	// the token, the private key stays out of the process list.
	tlsCertEnv = "SIDECAR_TLS_CERT"
	tlsKeyEnv  = "SIDECAR_TLS_KEY"
	// shutdownTimeout bounds graceful shutdown of each HTTP listener.
	shutdownTimeout = 10 * time.Second
)

type options struct {
	listen         string
	tlsListen      string
	configPath     string
	contextName    string
	connect        string
	allowedOrigins string
	hostService    string
	requestTimeout time.Duration
	execTimeout    time.Duration
	geoipDatabase  string
	geoipDir       string
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := newCommand().ExecuteContext(ctx); err != nil {
		cobra.CheckErr(err)
	}
}

func newCommand() *cobra.Command {
	opts := options{}
	cmd := &cobra.Command{
		Use:           "sidecar",
		Short:         "REST API and Scalar documentation server for Uncloud.",
		Version:       version,
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			return run(cmd.Context(), opts)
		},
	}
	cmd.Flags().StringVar(&opts.listen, "listen", "127.0.0.1:80", "HTTP listen address.")
	cmd.Flags().StringVar(&opts.tlsListen, "tls-listen", "",
		"Also serve the API over HTTPS on this address, with the key pair in "+tlsCertEnv+" and "+tlsKeyEnv+". Empty disables it.")
	cmd.Flags().StringVar(&opts.configPath, "uncloud-config", defaultConfigPath,
		"Path to the Uncloud configuration file.")
	cmd.Flags().StringVarP(&opts.contextName, "context", "c", "", "Cluster context to use.")
	cmd.Flags().StringVar(&opts.connect, "connect", "",
		"Connect directly using the same format as uc --connect: [ssh://]user@host[:port], ssh+go://user@host[:port], tcp://host:port, or unix:///path/to/uncloud.sock.")
	cmd.Flags().StringVar(&opts.allowedOrigins, "cors-origins", "http://localhost:3000,http://localhost:5173",
		"Comma-separated browser origins allowed by CORS. Use an empty value to disable CORS.")
	cmd.Flags().StringVar(&opts.hostService, "host-service", httpapi.DefaultHostServiceName,
		"Uncloud service name of the global sidecar used for host command execution.")
	cmd.Flags().DurationVar(&opts.requestTimeout, "request-timeout", httpapi.DefaultRequestTimeout,
		"Maximum duration of a request that is neither a command execution nor an event stream.")
	cmd.Flags().DurationVar(&opts.execTimeout, "exec-timeout", httpapi.DefaultExecTimeout,
		"Maximum duration of a container or host command execution.")
	cmd.Flags().StringVar(&opts.geoipDatabase, "geoip-database", "/usr/share/clowder/geoip/"+geoip.FileName,
		"GeoIP database shipped with the sidecar.")
	cmd.Flags().StringVar(&opts.geoipDir, "geoip-dir", "",
		"Host directory Alloy reads the GeoIP database from, through the host root mount. Empty skips installing it.")
	return cmd
}

// authToken reads the bearer token the HTTP API requires. Startup fails without
// it: the API runs commands as root on every cluster machine, so an instance
// without a token is a remote root shell for anyone who can reach it.
func authToken() (string, error) {
	token := os.Getenv(authTokenEnv)
	if token == "" {
		return "", fmt.Errorf(
			"%s is not set: the sidecar API executes privileged commands and refuses to serve without a bearer token",
			authTokenEnv,
		)
	}
	if len(token) < minAuthTokenLength {
		return "", fmt.Errorf("%s must be at least %d characters", authTokenEnv, minAuthTokenLength)
	}
	return token, nil
}

// tlsConfig reads the key pair for --tls-listen. Half a pair or an unreadable one
// fails startup rather than leaving the address unserved.
func tlsConfig() (*tls.Config, error) {
	cert, key := os.Getenv(tlsCertEnv), os.Getenv(tlsKeyEnv)
	if cert == "" || key == "" {
		return nil, fmt.Errorf("--tls-listen needs both %s and %s", tlsCertEnv, tlsKeyEnv)
	}
	pair, err := tls.X509KeyPair([]byte(cert), []byte(key))
	if err != nil {
		return nil, fmt.Errorf("load the key pair in %s and %s: %w", tlsCertEnv, tlsKeyEnv, err)
	}
	return &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS12}, nil
}

func run(ctx context.Context, opts options) error {
	token, err := authToken()
	if err != nil {
		return err
	}

	var tlsServerConfig *tls.Config
	if opts.tlsListen != "" {
		if tlsServerConfig, err = tlsConfig(); err != nil {
			return err
		}
	}

	if opts.geoipDir != "" {
		// Not fatal: the API must stay up. Monitoring setup checks for the file on every machine.
		if _, err := geoip.Install(opts.geoipDatabase, opts.geoipDir); err != nil {
			fmt.Fprintf(os.Stderr, "install GeoIP database: %v\n", err)
		}
	}

	specs, err := connectionSpecs(opts)
	if err != nil {
		return err
	}

	clusterClient, err := cluster.Connect(ctx, specs)
	if err != nil {
		return fmt.Errorf("connect to Uncloud cluster: %w", err)
	}
	defer func() { _ = clusterClient.Close() }()

	server, err := httpapi.New(httpapi.NewClientBackendWithHostService(clusterClient, opts.hostService), httpapi.Config{
		AuthToken:      token,
		AllowedOrigins: opts.allowedOrigins,
		Version:        version,
		MachineID:      os.Getenv("UNCLOUD_MACHINE_ID"),
		RequestTimeout: opts.requestTimeout,
		ExecTimeout:    opts.execTimeout,
		DialUncloud:    cluster.Dialer(specs),
	})
	if err != nil {
		return fmt.Errorf("create HTTP API: %w", err)
	}

	httpListener, err := net.Listen("tcp", opts.listen)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", opts.listen, err)
	}

	var tlsListener net.Listener
	if tlsServerConfig != nil {
		if tlsListener, err = tls.Listen("tcp", opts.tlsListen, tlsServerConfig); err != nil {
			_ = httpListener.Close()
			return fmt.Errorf("listen on %s: %w", opts.tlsListen, err)
		}
	}

	return serveApps(ctx, server, httpListener, tlsListener)
}

func serveApps(ctx context.Context, server *httpapi.Server, httpListener, tlsListener net.Listener) error {
	httpApp := server.App()
	apps := []*fiber.App{httpApp}
	listeners := []net.Listener{httpListener}

	var tlsApp *fiber.App
	if tlsListener != nil {
		// Separate *fiber.App sharing the same *httpapi.Server routes and state:
		// Fiber apps cannot serve two listeners concurrently.
		tlsApp = server.NewApp()
		apps = append(apps, tlsApp)
		listeners = append(listeners, tlsListener)
	}

	listenErr := make(chan error, len(apps))
	go func() {
		listenErr <- httpApp.Listener(httpListener, fiber.ListenConfig{DisableStartupMessage: true})
	}()
	if tlsApp != nil {
		go func() {
			listenErr <- tlsApp.Listener(tlsListener, fiber.ListenConfig{DisableStartupMessage: true})
		}()
	}

	shutdownAll := func() error {
		server.Close()
		var wg sync.WaitGroup
		errs := make([]error, len(apps))
		for i, app := range apps {
			wg.Add(1)
			go func(idx int, a *fiber.App, ln net.Listener) {
				defer wg.Done()
				errs[idx] = a.ShutdownWithTimeout(shutdownTimeout)
				_ = ln.Close()
			}(i, app, listeners[i])
		}
		wg.Wait()
		return errors.Join(errs...)
	}

	select {
	case <-ctx.Done():
		if err := shutdownAll(); err != nil {
			return fmt.Errorf("shut down HTTP API: %w", err)
		}
		return nil
	case err := <-listenErr:
		_ = shutdownAll()
		if err == nil || errors.Is(err, context.Canceled) {
			return nil
		}
		return fmt.Errorf("serve HTTP API: %w", err)
	}
}

func connectionSpecs(opts options) ([]cluster.Spec, error) {
	direct, err := cluster.ParseConnectFlag(opts.connect)
	if err != nil {
		return nil, err
	}
	if !direct.Empty() {
		if direct.Unix != "" {
			return cluster.UnixSpecs(direct.Unix), nil
		}
		return []cluster.Spec{direct}, nil
	}

	configPath := cluster.ExpandHome(opts.configPath)
	if cluster.Exists(configPath) {
		return cluster.LoadConfigSpecs(configPath, opts.contextName)
	}
	if specs := cluster.ExistingUnixSpecs(); len(specs) > 0 {
		return specs, nil
	}

	return nil, fmt.Errorf("no Uncloud connection found: set --connect, provide %s, or mount %s or %s",
		configPath, cluster.DefaultUncloudSockPath, cluster.LegacyUncloudSockPath)
}
