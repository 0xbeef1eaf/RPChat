package main

import (
	"net"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
)

// pathInfo is how this node currently reaches the remote peer, as reported in the "path" event.
type pathInfo struct {
	// Kind: "direct" (UDP straight to the peer), "derp" (relayed through a DERP server),
	// "peer-relay" (relayed through another tailnet node), "connecting" (no WireGuard handshake
	// yet), "peer-missing" (the remote is not in this node's netmap) or "down" (the node itself
	// is not running).
	Kind           string   `json:"kind"`
	Endpoint       string   `json:"endpoint,omitempty"`
	DerpRegion     string   `json:"derpRegion,omitempty"`
	DerpRegionName string   `json:"derpRegionName,omitempty"`
	HomeDerp       string   `json:"homeDerp,omitempty"`
	PeerOnline     bool     `json:"peerOnline"`
	HandshakeAgoS  int64    `json:"handshakeAgoSec,omitempty"`
	BackendState   string   `json:"backendState,omitempty"`
	Health         []string `json:"health,omitempty"`
}

// sameAs reports whether two snapshots describe the same path (ignoring the handshake age, which
// changes on every poll).
func (p pathInfo) sameAs(o pathInfo) bool {
	return p.Kind == o.Kind && p.Endpoint == o.Endpoint && p.DerpRegion == o.DerpRegion &&
		p.HomeDerp == o.HomeDerp && p.PeerOnline == o.PeerOnline && p.BackendState == o.BackendState &&
		strings.Join(p.Health, "\n") == strings.Join(o.Health, "\n")
}

func (p pathInfo) event(extra map[string]any) map[string]any {
	ev := map[string]any{
		"ev":         "path",
		"kind":       p.Kind,
		"peerOnline": p.PeerOnline,
	}
	if p.Endpoint != "" {
		ev["endpoint"] = p.Endpoint
	}
	if p.DerpRegion != "" {
		ev["derpRegion"] = p.DerpRegion
	}
	if p.DerpRegionName != "" {
		ev["derpRegionName"] = p.DerpRegionName
	}
	if p.HomeDerp != "" {
		ev["homeDerp"] = p.HomeDerp
	}
	if p.HandshakeAgoS > 0 {
		ev["handshakeAgoSec"] = p.HandshakeAgoS
	}
	if p.BackendState != "" {
		ev["backendState"] = p.BackendState
	}
	if len(p.Health) > 0 {
		ev["health"] = p.Health
	}
	for k, v := range extra {
		ev[k] = v
	}
	return ev
}

// findPeer returns the peer that `remoteHost` (a MagicDNS name or a tailnet IP) names.
func findPeer(st *ipnstate.Status, remoteHost string) *ipnstate.PeerStatus {
	if st == nil {
		return nil
	}
	want := strings.ToLower(strings.TrimSuffix(strings.Trim(remoteHost, "[]"), "."))
	ip := net.ParseIP(want)
	for _, p := range st.Peer {
		if p == nil {
			continue
		}
		if ip == nil {
			name := strings.ToLower(strings.TrimSuffix(p.DNSName, "."))
			if name == want || strings.SplitN(name, ".", 2)[0] == want {
				return p
			}
			continue
		}
		for _, a := range p.TailscaleIPs {
			if net.IP(a.AsSlice()).Equal(ip) {
				return p
			}
		}
	}
	return nil
}

// computePath summarises how `st` reaches `remoteHost`. `derpMap` (optional) names DERP regions.
func computePath(st *ipnstate.Status, remoteHost string, derpMap *tailcfg.DERPMap, now time.Time) pathInfo {
	var info pathInfo
	if st == nil {
		info.Kind = "down"
		return info
	}
	info.BackendState = st.BackendState
	if len(st.Health) > 0 {
		info.Health = append([]string(nil), st.Health...)
		sort.Strings(info.Health)
	}
	if st.Self != nil {
		info.HomeDerp = st.Self.Relay
	}
	if st.BackendState != "" && st.BackendState != "Running" {
		info.Kind = "down"
		return info
	}
	peer := findPeer(st, remoteHost)
	if peer == nil {
		info.Kind = "peer-missing"
		return info
	}
	info.PeerOnline = peer.Online
	if !peer.LastHandshake.IsZero() {
		info.HandshakeAgoS = int64(now.Sub(peer.LastHandshake).Seconds())
	}
	switch {
	case peer.CurAddr != "":
		info.Kind = "direct"
		info.Endpoint = peer.CurAddr
	case peer.PeerRelay != "":
		info.Kind = "peer-relay"
		info.Endpoint = peer.PeerRelay
	case peer.Relay != "" && !peer.LastHandshake.IsZero():
		info.Kind = "derp"
		info.DerpRegion = peer.Relay
	default:
		info.Kind = "connecting"
		info.DerpRegion = peer.Relay
	}
	if info.DerpRegion != "" && derpMap != nil {
		for _, r := range derpMap.Regions {
			if r != nil && r.RegionCode == info.DerpRegion {
				info.DerpRegionName = r.RegionName
				break
			}
		}
	}
	return info
}

// interestingLog matches tsnet log lines worth surfacing without --verbose: path changes, DERP,
// link changes, health and control-plane trouble.
var interestingLog = regexp.MustCompile(`(?i)(link ?change|netmon|rebind|derp|netcheck|health|unhealthy|magicsock: (endpoints|disco: node .* now using)|control|login|auth|error|fail|timeout|timed out|unreachable|no route|network is down)`)

// logLimiter passes at most `burst` lines per `window`, then reports how many it dropped.
type logLimiter struct {
	mu         sync.Mutex
	burst      int
	window     time.Duration
	windowFrom time.Time
	count      int
	dropped    int
}

func newLogLimiter(burst int, window time.Duration) *logLimiter {
	return &logLimiter{burst: burst, window: window}
}

// allow returns whether to print a line now, and how many lines were dropped since the last one
// printed (to report alongside it).
func (l *logLimiter) allow(now time.Time) (bool, int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if now.Sub(l.windowFrom) >= l.window {
		l.windowFrom = now
		l.count = 0
	}
	if l.count >= l.burst {
		l.dropped++
		return false, 0
	}
	l.count++
	d := l.dropped
	l.dropped = 0
	return true, d
}
