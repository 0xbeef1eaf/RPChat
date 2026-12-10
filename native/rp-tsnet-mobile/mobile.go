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
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/net/netmon"
	"tailscale.com/tsnet"
)

// EventListener receives lifecycle events from the embedded userspace tailnet node.
// All method signatures use gomobile-compatible primitive types only.
type EventListener interface {
	OnAuthURL(url string)
	OnReady(localAddr string, dnsName string, ipsCsv string)
	OnError(message string)
}

// InterfaceProvider supplies OS network interfaces from Android's Java NetworkInterface API
// because Android 11+ SELinux blocks Go's NETLINK_ROUTE (netlinkrib) socket for app UIDs.
// Each newline-separated entry has the format:
//
//	name|index|mtu|flagsCsv|cidr1,cidr2,...
//
// where flagsCsv is a comma-separated list of: up,loopback,broadcast,multicast,p2p.
type InterfaceProvider interface {
	GetInterfaces() string
}

// SetInterfacesProvider registers a Java/Swift-backed network interface enumerator with
// Tailscale's netmon. When the provider returns at least one interface, Tailscale uses those
// real interfaces (enabling direct LAN peer-to-peer WireGuard on Wi-Fi); otherwise it falls
// back to androidbin's synthetic outbound-route interface.
func SetInterfacesProvider(provider InterfaceProvider) {
	if provider == nil {
		netmon.RegisterInterfaceGetter(nil)
		return
	}
	netmon.RegisterInterfaceGetter(func() ([]netmon.Interface, error) {
		ifaces := parseInterfacesSpec(provider.GetInterfaces())
		if len(ifaces) > 0 {
			return ifaces, nil
		}
		if fb, ok := netmon.HookInterfacesFallback.GetOk(); ok {
			if ret, err := fb(); err == nil && len(ret) > 0 {
				return ret, nil
			}
		}
		stdIfaces, err := net.Interfaces()
		if err != nil {
			return nil, err
		}
		ret := make([]netmon.Interface, len(stdIfaces))
		for i := range stdIfaces {
			ret[i].Interface = &stdIfaces[i]
		}
		return ret, nil
	})
}

func parseInterfacesSpec(spec string) []netmon.Interface {
	var out []netmon.Interface
	for _, rawLine := range strings.Split(spec, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		parts := strings.Split(line, "|")
		if len(parts) < 5 {
			continue
		}
		name := strings.TrimSpace(parts[0])
		if name == "" {
			continue
		}
		idx, _ := strconv.Atoi(strings.TrimSpace(parts[1]))
		mtu, _ := strconv.Atoi(strings.TrimSpace(parts[2]))
		if mtu <= 0 {
			mtu = 1500
		}
		var flags net.Flags
		for _, tok := range strings.Split(parts[3], ",") {
			switch strings.TrimSpace(strings.ToLower(tok)) {
			case "up":
				flags |= net.FlagUp | net.FlagRunning
			case "loopback":
				flags |= net.FlagLoopback
			case "broadcast":
				flags |= net.FlagBroadcast
			case "multicast":
				flags |= net.FlagMulticast
			case "p2p":
				flags |= net.FlagPointToPoint
			}
		}
		var addrs []net.Addr
		for _, rawCidr := range strings.Split(parts[4], ",") {
			cidr := strings.TrimSpace(rawCidr)
			if cidr == "" {
				continue
			}
			// Strip IPv6 zone suffix (e.g. "fe80::1%wlan0/64") if present.
			if pct := strings.IndexByte(cidr, '%'); pct >= 0 {
				if slash := strings.IndexByte(cidr[pct:], '/'); slash >= 0 {
					cidr = cidr[:pct] + cidr[pct+slash:]
				} else {
					cidr = cidr[:pct]
				}
			}
			if pfx, err := netip.ParsePrefix(cidr); err == nil {
				ip := pfx.Addr().Unmap()
				bits := ip.BitLen()
				ones := pfx.Bits()
				if ones < 0 || ones > bits {
					ones = bits
				}
				addrs = append(addrs, &net.IPNet{
					IP:   ip.AsSlice(),
					Mask: net.CIDRMask(ones, bits),
				})
			} else if ip, err := netip.ParseAddr(cidr); err == nil {
				ip = ip.Unmap()
				bits := ip.BitLen()
				addrs = append(addrs, &net.IPNet{
					IP:   ip.AsSlice(),
					Mask: net.CIDRMask(bits, bits),
				})
			}
		}
		if len(addrs) == 0 {
			continue
		}
		out = append(out, netmon.Interface{
			Interface: &net.Interface{
				Index: idx,
				MTU:   mtu,
				Name:  name,
				Flags: flags,
			},
			AltAddrs: addrs,
		})
	}
	return out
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
	if err := ensureMobileEnv(stateDir); err != nil {
		return nil, fmt.Errorf("prepare mobile env: %w", err)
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

// ensureMobileEnv populates standard directory environment variables inside stateDir.
// On Android app UIDs, HOME, XDG_CACHE_HOME, TMPDIR, and TS_LOGS_DIR are unset, cwd is "/",
// and /tmp does not exist — causing tailscale.com/logpolicy.LogsDir() (called inside
// ipnlocal.NewLocalBackend) to panic with "no safe place found to store log state".
func ensureMobileEnv(stateDir string) error {
	logsDir := filepath.Join(stateDir, "logs")
	tmpDir := filepath.Join(stateDir, "tmp")
	cacheDir := filepath.Join(stateDir, "cache")
	for _, dir := range []string{logsDir, tmpDir, cacheDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	_ = os.Setenv("TS_LOGS_DIR", logsDir)
	if os.Getenv("TMPDIR") == "" {
		_ = os.Setenv("TMPDIR", tmpDir)
	}
	if os.Getenv("HOME") == "" {
		_ = os.Setenv("HOME", stateDir)
	}
	if os.Getenv("XDG_CACHE_HOME") == "" {
		_ = os.Setenv("XDG_CACHE_HOME", cacheDir)
	}
	if os.Getenv("XDG_CONFIG_HOME") == "" {
		_ = os.Setenv("XDG_CONFIG_HOME", stateDir)
	}
	return nil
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
