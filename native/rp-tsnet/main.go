// rp-tsnet: app-local userspace Tailscale (tsnet) sidecar for rpchat server & desktop clients.
//
// Each node runs its own isolated userspace WireGuard tailnet stack (no root or host tailscaled
// required), enabling direct LAN peer-to-peer connections and Tailscale/Headscale-coordinated
// NAT traversal / DERP relay when remote.
//
// Modes:
//
//	rp-tsnet listen --state <dir> --hostname <name> --target <127.0.0.1:port> [--port 47841] [--control-url <url>]
//	rp-tsnet dial   --state <dir> --hostname <name> --remote <host:port>      [--listen 127.0.0.1:0] [--control-url <url>]
//
// Structured JSON lines emitted on stdout:
//
//	{"ev":"auth-url","url":"https://login.tailscale.com/..."}
//	{"ev":"ready","dnsName":"...","ips":["100.x.y.z"],"listenAddr":"...","localAddr":"..."}
//	{"ev":"error","message":"..."}
//	{"ev":"path","kind":"direct|derp|peer-relay|connecting|peer-missing|down","endpoint":"ip:port",
//	 "derpRegion":"nyc","derpRegionName":"New York City","homeDerp":"nyc","peerOnline":true,"health":[...]}
//	  (dial mode: on start, whenever the route to the remote changes, and on a "status" command)
//	{"ev":"dial-error","message":"...","path":{...}}  (dial mode: a forwarded connection could not reach the remote)
//
// Dial mode reads commands from stdin, one per line:
//
//	status   emit a "path" event now
//	rebind   re-bind sockets and re-STUN (after the host's network changed), then emit "path"
//
// Without --verbose, tsnet log lines about links, DERP, health and control-plane trouble still go
// to stderr (prefixed "[tsnet] "), at most 20 a minute.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/tsnet"
)

var stdoutMu sync.Mutex

func emitEvent(ev map[string]any) {
	stdoutMu.Lock()
	defer stdoutMu.Unlock()
	b, err := json.Marshal(ev)
	if err != nil {
		return
	}
	fmt.Println(string(b))
}

func emitError(msg string) {
	emitEvent(map[string]any{"ev": "error", "message": msg})
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: rp-tsnet <listen|dial> [flags]")
		os.Exit(2)
	}

	mode := os.Args[1]
	fs := flag.NewFlagSet(mode, flag.ExitOnError)
	stateDir := fs.String("state", "", "directory to store tsnet state")
	hostname := fs.String("hostname", "rpchat", "tailnet node hostname")
	controlURL := fs.String("control-url", os.Getenv("TS_CONTROL_URL"), "optional custom control plane URL (e.g. Headscale)")
	authKey := fs.String("auth-key", os.Getenv("TS_AUTHKEY"), "optional Tailscale auth key")
	ephemeral := fs.Bool("ephemeral", false, "register as an ephemeral tailnet node")
	verbose := fs.Bool("verbose", false, "emit tsnet debug logs to stderr")

	// listen mode flags
	target := fs.String("target", "", "local TCP target address to forward to (listen mode, e.g. 127.0.0.1:47841)")
	port := fs.Int("port", 47841, "TCP port to listen on inside the tailnet (listen mode)")

	// dial mode flags
	remote := fs.String("remote", "", "remote tailnet host:port to dial (dial mode)")
	listenLocal := fs.String("listen", "127.0.0.1:0", "local loopback listen address (dial mode)")

	_ = fs.Parse(os.Args[2:])

	if *stateDir == "" {
		emitError("--state is required")
		os.Exit(2)
	}
	if err := os.MkdirAll(*stateDir, 0o700); err != nil {
		emitError(fmt.Sprintf("failed to create state dir: %v", err))
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	logLimit := newLogLimiter(20, time.Minute)
	srv := &tsnet.Server{
		Dir:        *stateDir,
		Hostname:   *hostname,
		AuthKey:    *authKey,
		ControlURL: *controlURL,
		Ephemeral:  *ephemeral,
		Logf: func(format string, args ...any) {
			line := strings.TrimRight(fmt.Sprintf(format, args...), "\n")
			if !*verbose {
				if !interestingLog.MatchString(line) {
					return
				}
				ok, dropped := logLimit.allow(time.Now())
				if !ok {
					return
				}
				if dropped > 0 {
					fmt.Fprintf(os.Stderr, "[tsnet] (%d log lines suppressed)\n", dropped)
				}
			}
			fmt.Fprintf(os.Stderr, "[tsnet] %s\n", line)
		},
	}
	defer srv.Close()

	if err := srv.Start(); err != nil {
		emitError(fmt.Sprintf("tsnet start failed: %v", err))
		os.Exit(1)
	}

	lc, err := srv.LocalClient()
	if err != nil {
		emitError(fmt.Sprintf("tsnet LocalClient failed: %v", err))
		os.Exit(1)
	}

	// Watch the IPN bus so interactive login URLs are printed immediately while waiting for Up().
	go func() {
		watcher, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState)
		if err != nil {
			return
		}
		defer watcher.Close()
		var lastAuthURL string
		for {
			n, err := watcher.Next()
			if err != nil {
				return
			}
			if n.BrowseToURL != nil && *n.BrowseToURL != "" && *n.BrowseToURL != lastAuthURL {
				lastAuthURL = *n.BrowseToURL
				emitEvent(map[string]any{"ev": "auth-url", "url": lastAuthURL})
			}
		}
	}()

	status, err := srv.Up(ctx)
	if err != nil {
		emitError(fmt.Sprintf("tsnet up failed: %v", err))
		os.Exit(1)
	}

	var ips []string
	for _, ip := range status.TailscaleIPs {
		ips = append(ips, ip.String())
	}
	dnsName := ""
	if status.Self != nil {
		dnsName = strings.TrimSuffix(status.Self.DNSName, ".")
	}

	switch mode {
	case "listen":
		if *target == "" {
			emitError("--target is required in listen mode")
			os.Exit(2)
		}
		runListen(ctx, srv, *port, *target, dnsName, ips)
	case "dial":
		if *remote == "" {
			emitError("--remote is required in dial mode")
			os.Exit(2)
		}
		runDial(ctx, srv, lc, *listenLocal, *remote, dnsName, ips)
	default:
		emitError(fmt.Sprintf("unknown mode %q (expected listen or dial)", mode))
		os.Exit(2)
	}
}

func runListen(ctx context.Context, srv *tsnet.Server, port int, target string, dnsName string, ips []string) {
	addr := fmt.Sprintf(":%d", port)
	ln, err := srv.Listen("tcp", addr)
	if err != nil {
		emitError(fmt.Sprintf("tsnet listen %s failed: %v", addr, err))
		os.Exit(1)
	}
	defer ln.Close()

	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()

	emitEvent(map[string]any{
		"ev":         "ready",
		"mode":       "listen",
		"dnsName":    dnsName,
		"ips":        ips,
		"port":       port,
		"listenAddr": ln.Addr().String(),
	})

	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			continue
		}
		go proxyConn(conn, func() (net.Conn, error) {
			return net.DialTimeout("tcp", target, 10*time.Second)
		})
	}
}

func runDial(ctx context.Context, srv *tsnet.Server, lc *local.Client, listenLocal string, remote string, dnsName string, ips []string) {
	ln, err := net.Listen("tcp", listenLocal)
	if err != nil {
		emitError(fmt.Sprintf("local listen %s failed: %v", listenLocal, err))
		os.Exit(1)
	}
	defer ln.Close()

	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()

	emitEvent(map[string]any{
		"ev":        "ready",
		"mode":      "dial",
		"dnsName":   dnsName,
		"ips":       ips,
		"localAddr": ln.Addr().String(),
		"remote":    remote,
	})

	remoteHost, _, err := net.SplitHostPort(remote)
	if err != nil {
		remoteHost = remote
	}
	pw := &pathWatcher{lc: lc, remoteHost: remoteHost}
	pw.report(ctx, true)
	go pw.run(ctx)
	go readCommands(ctx, lc, pw)

	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			continue
		}
		go proxyConn(conn, func() (net.Conn, error) {
			dialCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			defer cancel()
			c, err := srv.Dial(dialCtx, "tcp", remote)
			if err != nil {
				path := pw.snapshot(ctx)
				emitEvent(map[string]any{"ev": "dial-error", "message": fmt.Sprintf("dial %s: %v", remote, err), "path": path.event(nil)})
			}
			return c, err
		})
	}
}

// pathWatcher polls the node's status and emits a "path" event when the route to the remote changes.
type pathWatcher struct {
	lc         *local.Client
	remoteHost string
	mu         sync.Mutex
	last       *pathInfo
}

func (w *pathWatcher) snapshot(ctx context.Context) pathInfo {
	sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	st, err := w.lc.Status(sctx)
	if err != nil {
		return pathInfo{Kind: "down", Health: []string{fmt.Sprintf("status: %v", err)}}
	}
	dm, _ := w.lc.CurrentDERPMap(sctx)
	return computePath(st, w.remoteHost, dm, time.Now())
}

// report emits the current path if it changed since the last report, or always when `force`.
func (w *pathWatcher) report(ctx context.Context, force bool) {
	p := w.snapshot(ctx)
	w.mu.Lock()
	changed := w.last == nil || !w.last.sameAs(p)
	w.last = &p
	w.mu.Unlock()
	if changed || force {
		emitEvent(p.event(nil))
	}
}

func (w *pathWatcher) run(ctx context.Context) {
	t := time.NewTicker(3 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			w.report(ctx, false)
		}
	}
}

// readCommands handles the dial-mode stdin commands ("status", "rebind").
func readCommands(ctx context.Context, lc *local.Client, pw *pathWatcher) {
	sc := bufio.NewScanner(os.Stdin)
	for sc.Scan() {
		if ctx.Err() != nil {
			return
		}
		switch strings.TrimSpace(sc.Text()) {
		case "status":
			pw.report(ctx, true)
		case "rebind":
			actx, cancel := context.WithTimeout(ctx, 10*time.Second)
			for _, action := range []string{"rebind", "restun"} {
				if err := lc.DebugAction(actx, action); err != nil {
					fmt.Fprintf(os.Stderr, "[tsnet] %s failed: %v\n", action, err)
				}
			}
			cancel()
			pw.report(ctx, true)
		}
	}
}

func proxyConn(src net.Conn, dialDst func() (net.Conn, error)) {
	defer src.Close()
	dst, err := dialDst()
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
