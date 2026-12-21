package httpapi

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humafiber"
)

const (
	// uncloudProtocol is the Upgrade token of a raw connection to the Uncloud API.
	uncloudProtocol = "uncloud"
	// maxUncloudConnections caps open connections; a uc command needs one or two.
	maxUncloudConnections = 16
	// defaultUncloudRelayIdleTimeout closes a hijacked relay when neither side
	// transfers bytes for this long, preventing half-open clients from pinning relay slots.
	defaultUncloudRelayIdleTimeout = 10 * time.Minute
)

// switchingProtocols is written by hand: with HijackSetNoResponse fasthttp sends no response.
func switchingProtocols(protocol string) string {
	return "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + protocol + "\r\n\r\n"
}

// requireUpgrade answers 426 unless the request asks to switch to protocol.
func requireUpgrade(connection, upgrade, protocol string) error {
	if listsToken(connection, "upgrade") && strings.EqualFold(strings.TrimSpace(upgrade), protocol) {
		return nil
	}
	return huma.ErrorWithHeaders(
		huma.NewError(http.StatusUpgradeRequired, "send Connection: Upgrade and Upgrade: "+protocol),
		http.Header{"Upgrade": {protocol}},
	)
}

type connectUncloudInput struct {
	Connection string `header:"Connection" doc:"Must list Upgrade."`
	Upgrade    string `header:"Upgrade" doc:"Must be uncloud."`
}

// connectUncloud relays the connection to the Uncloud API, which the token's root access already covers.
func (s *Server) connectUncloud(ctx context.Context, input *connectUncloudInput) (*huma.StreamResponse, error) {
	if s.dialUncloud == nil {
		return nil, huma.Error501NotImplemented("this sidecar reaches Uncloud over SSH, which it cannot relay")
	}
	// uc would add a machine to the cluster mid-removal.
	if s.removing.Load() {
		return nil, errRemovingMachine()
	}
	if err := requireUpgrade(input.Connection, input.Upgrade, uncloudProtocol); err != nil {
		return nil, err
	}
	if s.shutdownCtx.Err() != nil {
		return nil, huma.Error503ServiceUnavailable("server is shutting down")
	}

	select {
	case s.uncloudConnections <- struct{}{}:
	default:
		return nil, huma.Error503ServiceUnavailable("too many open Uncloud connections")
	}
	upstream, err := s.dialUncloud(ctx)
	if err != nil {
		<-s.uncloudConnections
		return nil, huma.Error502BadGateway("connect to the Uncloud API: " + err.Error())
	}

	var releaseOnce sync.Once
	release := func() {
		releaseOnce.Do(func() {
			_ = upstream.Close()
			<-s.uncloudConnections
		})
	}

	return &huma.StreamResponse{Body: func(ctx huma.Context) {
		hijacked := false
		defer func() {
			if !hijacked {
				release()
			}
		}()

		idleTimeout := s.relayIdleTimeout
		request := humafiber.Unwrap(ctx).RequestCtx()
		request.HijackSetNoResponse(true)
		request.Hijack(func(conn net.Conn) {
			defer release()

			if idleTimeout > 0 {
				_ = conn.SetWriteDeadline(time.Now().Add(idleTimeout))
			}
			if _, err := io.WriteString(conn, switchingProtocols(uncloudProtocol)); err != nil {
				return
			}
			relay(s.shutdownCtx, conn, upstream, idleTimeout)
		})
		hijacked = true
	}}, nil
}

// relayDeadlines coordinates idle deadline refreshes with immediate expiry on
// shutdown or peer disconnect, so a concurrent refresh cannot overwrite an
// immediate deadline.
type relayDeadlines struct {
	mu       sync.Mutex
	expired  bool
	client   net.Conn
	upstream net.Conn
}

func (d *relayDeadlines) refreshRead(conn net.Conn, timeout time.Duration) bool {
	if timeout <= 0 {
		return true
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.expired {
		return false
	}
	_ = conn.SetReadDeadline(time.Now().Add(timeout))
	return true
}

func (d *relayDeadlines) refreshBoth(timeout time.Duration) bool {
	if timeout <= 0 {
		return true
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.expired {
		return false
	}
	deadline := time.Now().Add(timeout)
	_ = d.client.SetDeadline(deadline)
	_ = d.upstream.SetDeadline(deadline)
	return true
}

func (d *relayDeadlines) expire() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.expired = true
	now := time.Now()
	// A hijacked connection ignores Close until the handler returns, so a deadline unblocks it.
	_ = d.client.SetDeadline(now)
	_ = d.upstream.SetDeadline(now)
}

// relay copies bytes both ways until either side stops, goes idle past
// idleTimeout, or ctx is cancelled.
func relay(ctx context.Context, client, upstream net.Conn, idleTimeout time.Duration) {
	relayCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	deadlines := &relayDeadlines{client: client, upstream: upstream}
	stopDone := make(chan struct{})
	go func() {
		defer close(stopDone)
		<-relayCtx.Done()
		deadlines.expire()
	}()

	done := make(chan struct{}, 2)
	pipe := func(dst, src net.Conn) {
		defer func() {
			cancel()
			done <- struct{}{}
		}()
		_ = copyWithIdleTimeout(dst, src, deadlines, idleTimeout)
	}

	go pipe(upstream, client)
	go pipe(client, upstream)
	<-done
	<-done
	<-stopDone
}

func copyWithIdleTimeout(dst, src net.Conn, deadlines *relayDeadlines, idleTimeout time.Duration) error {
	buf := make([]byte, 32*1024)
	for {
		if !deadlines.refreshRead(src, idleTimeout) {
			return net.ErrClosed
		}
		n, readErr := src.Read(buf)
		if n > 0 {
			if !deadlines.refreshBoth(idleTimeout) {
				return net.ErrClosed
			}
			if _, writeErr := dst.Write(buf[:n]); writeErr != nil {
				return writeErr
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return nil
			}
			return readErr
		}
	}
}

// listsToken reports whether a comma-separated header value contains token, ignoring case.
func listsToken(header, token string) bool {
	for part := range strings.SplitSeq(header, ",") {
		if strings.EqualFold(strings.TrimSpace(part), token) {
			return true
		}
	}
	return false
}
