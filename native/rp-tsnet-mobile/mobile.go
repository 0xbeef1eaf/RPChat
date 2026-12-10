// Package rptsnet exposes a gomobile-bindable userspace Tailnet (tsnet) dialer for the
// RPChat Flutter mobile companion (Android AAR / iOS XCFramework).
//
// Because tsnet runs completely in userspace inside the app process, the mobile companion
// requires no Android VpnService permission and no iOS NetworkExtension entitlement, and never
// conflicts with the OS's own VPN or Tailscale app. Traffic still gets direct LAN peer-to-peer
// WireGuard connections and Tailscale/Headscale-coordinated NAT traversal / DERP fallback.
package rptsnet

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"sync"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/tsnet"
)

// EventListener receives lifecycle events from the embedded userspace tailnet node.
// All method signatures use gomobile-compatible primitive types only.
type EventListener interface {
	OnAuthURL(url string)
	OnReady(localAddr string, dnsName string, ipsCsv string)
	OnError(message string)
}

// Dialer owns an in-process userspace tsnet node and a loopback TCP forwarder to a single
// remote tailnet host:port.
type Dialer struct {
	mu        sync.Mutex
	srv       *tsnet.Server
	ln        net.Listener
	cancel    context.CancelFunc
	localAddr string
	closed    bool
}

// StartDialer starts an isolated userspace tsnet node stored under stateDir, dials
// remoteHostPort (e.g. "rpchat-server.tail1234.ts.net:47841") over the tailnet, and opens a
// local loopback TCP forwarder (127.0.0.1:<ephemeralPort>) for Dart's WebSocket client.
//
// StartDialer returns immediately after starting the node; status is delivered asynchronously
// via listener (OnAuthURL when interactive Tailscale login is needed, then OnReady once the
// local forwarder is accepting connections, or OnError on failure).
func StartDialer(
	stateDir string,
	hostname string,
	remoteHostPort string,
	controlURL string,
	authKey string,
	listener EventListener,
) (*Dialer, error) {
	if strings.TrimSpace(stateDir) == "" {
		return nil, errors.New("stateDir is required")
	}
	if strings.TrimSpace(remoteHostPort) == "" {
		return nil, errors.New("remoteHostPort is required")
	}
	if strings.TrimSpace(hostname) == "" {
		hostname = "rpchat-phone"
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, fmt.Errorf("create stateDir: %w", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	srv := &tsnet.Server{
		Dir:        stateDir,
		Hostname:   hostname,
		AuthKey:    authKey,
		ControlURL: controlURL,
		Logf:       func(string, ...any) {},
	}
	if err := srv.Start(); err != nil {
		cancel()
		return nil, fmt.Errorf("tsnet start: %w", err)
	}

	d := &Dialer{
		srv:    srv,
		cancel: cancel,
	}

	go d.run(ctx, remoteHostPort, listener)
	return d, nil
}

// LocalAddr returns the loopback listen address ("127.0.0.1:<port>") once OnReady has fired,
// or an empty string before the node is ready.
func (d *Dialer) LocalAddr() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.localAddr
}

// Stop shuts down the loopback listener and the embedded tsnet node cleanly.
func (d *Dialer) Stop() error {
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return nil
	}
	d.closed = true
	ln := d.ln
	srv := d.srv
	cancel := d.cancel
	d.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if ln != nil {
		_ = ln.Close()
	}
	if srv != nil {
		return srv.Close()
	}
	return nil
}

func (d *Dialer) run(ctx context.Context, remoteHostPort string, listener EventListener) {
	lc, err := d.srv.LocalClient()
	if err != nil {
		if listener != nil {
			listener.OnError(fmt.Sprintf("tsnet local client: %v", err))
		}
		_ = d.Stop()
		return
	}

	// Stream interactive Tailscale login URLs to the Flutter UI while Up() waits.
	go func() {
		watcher, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState)
		if err != nil {
			return
		}
		defer watcher.Close()
		var lastURL string
		for {
			n, err := watcher.Next()
			if err != nil {
				return
			}
			if n.BrowseToURL != nil && *n.BrowseToURL != "" && *n.BrowseToURL != lastURL {
				lastURL = *n.BrowseToURL
				if listener != nil {
					listener.OnAuthURL(lastURL)
				}
			}
		}
	}()

	status, err := d.srv.Up(ctx)
	if err != nil {
		if ctx.Err() == nil && listener != nil {
			listener.OnError(fmt.Sprintf("tsnet up: %v", err))
		}
		_ = d.Stop()
		return
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		if listener != nil {
			listener.OnError(fmt.Sprintf("local listen: %v", err))
		}
		_ = d.Stop()
		return
	}

	localAddr := ln.Addr().String()
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		_ = ln.Close()
		return
	}
	d.ln = ln
	d.localAddr = localAddr
	d.mu.Unlock()

	var ips []string
	for _, ip := range status.TailscaleIPs {
		ips = append(ips, ip.String())
	}
	dnsName := ""
	if status.Self != nil {
		dnsName = strings.TrimSuffix(status.Self.DNSName, ".")
	}

	if listener != nil {
		listener.OnReady(localAddr, dnsName, strings.Join(ips, ","))
	}

	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			return
		}
		go d.proxyConn(ctx, conn, remoteHostPort)
	}
}

func (d *Dialer) proxyConn(ctx context.Context, src net.Conn, remoteHostPort string) {
	defer src.Close()
	dialCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	dst, err := d.srv.Dial(dialCtx, "tcp", remoteHostPort)
	if err != nil {
		return
	}
	defer dst.Close()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(dst, src)
		if tc, ok := dst.(interface{ CloseWrite() error }); ok {
			_ = tc.CloseWrite()
		}
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(src, dst)
		if tc, ok := src.(interface{ CloseWrite() error }); ok {
			_ = tc.CloseWrite()
		}
	}()
	wg.Wait()
}
