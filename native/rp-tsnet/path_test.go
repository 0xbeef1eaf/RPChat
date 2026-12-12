package main

import (
	"net/netip"
	"testing"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
)

func testStatus(peer *ipnstate.PeerStatus) *ipnstate.Status {
	st := &ipnstate.Status{
		BackendState: "Running",
		Self:         &ipnstate.PeerStatus{Relay: "lhr"},
		Peer:         map[key.NodePublic]*ipnstate.PeerStatus{},
	}
	if peer != nil {
		st.Peer[key.NewNode().Public()] = peer
	}
	return st
}

var derpMap = &tailcfg.DERPMap{Regions: map[tailcfg.DERPRegionID]*tailcfg.DERPRegion{
	1: {RegionID: 1, RegionCode: "lhr", RegionName: "London"},
	2: {RegionID: 2, RegionCode: "fra", RegionName: "Frankfurt"},
}}

func server(mod func(p *ipnstate.PeerStatus)) *ipnstate.PeerStatus {
	p := &ipnstate.PeerStatus{
		DNSName:      "beefaced.tail538284.ts.net.",
		TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.123.207.77"), netip.MustParseAddr("fd7a:115c:a1e0::d32d:cf4e")},
		Online:       true,
		Relay:        "fra",
	}
	mod(p)
	return p
}

func TestComputePath(t *testing.T) {
	now := time.Now()
	hs := now.Add(-10 * time.Second)

	direct := computePath(testStatus(server(func(p *ipnstate.PeerStatus) {
		p.CurAddr = "192.168.1.20:41641"
		p.LastHandshake = hs
	})), "beefaced.tail538284.ts.net", derpMap, now)
	if direct.Kind != "direct" || direct.Endpoint != "192.168.1.20:41641" || direct.HomeDerp != "lhr" || direct.HandshakeAgoS != 10 {
		t.Fatalf("direct: %+v", direct)
	}

	relayed := computePath(testStatus(server(func(p *ipnstate.PeerStatus) { p.LastHandshake = hs })), "100.123.207.77", derpMap, now)
	if relayed.Kind != "derp" || relayed.DerpRegion != "fra" || relayed.DerpRegionName != "Frankfurt" {
		t.Fatalf("derp: %+v", relayed)
	}

	v6 := computePath(testStatus(server(func(p *ipnstate.PeerStatus) { p.LastHandshake = hs })), "[fd7a:115c:a1e0::d32d:cf4e]", derpMap, now)
	if v6.Kind != "derp" {
		t.Fatalf("ipv6 lookup: %+v", v6)
	}

	noHandshake := computePath(testStatus(server(func(p *ipnstate.PeerStatus) {})), "beefaced", nil, now)
	if noHandshake.Kind != "connecting" {
		t.Fatalf("connecting: %+v", noHandshake)
	}

	missing := computePath(testStatus(nil), "beefaced.tail538284.ts.net", nil, now)
	if missing.Kind != "peer-missing" {
		t.Fatalf("missing: %+v", missing)
	}

	st := testStatus(nil)
	st.BackendState = "NeedsLogin"
	if down := computePath(st, "x", nil, now); down.Kind != "down" || down.BackendState != "NeedsLogin" {
		t.Fatalf("down: %+v", down)
	}

	if !direct.sameAs(direct) || direct.sameAs(relayed) {
		t.Fatal("sameAs")
	}
}

func TestLogLimiter(t *testing.T) {
	l := newLogLimiter(2, time.Minute)
	t0 := time.Now()
	if ok, _ := l.allow(t0); !ok {
		t.Fatal("1st")
	}
	if ok, _ := l.allow(t0); !ok {
		t.Fatal("2nd")
	}
	if ok, _ := l.allow(t0); ok {
		t.Fatal("3rd should be dropped")
	}
	ok, dropped := l.allow(t0.Add(2 * time.Minute))
	if !ok || dropped != 1 {
		t.Fatalf("after window: ok=%v dropped=%d", ok, dropped)
	}
}

func TestInterestingLog(t *testing.T) {
	for _, line := range []string{
		"LinkChange: major, rebinding. New state: ...",
		"magicsock: disco: node [abc] d:1234 now using 192.168.1.20:41641",
		"derphttp.Client.Connect: connecting to derp-1 (lhr)",
		"health(warnable=no-derp-connection): error: ...",
	} {
		if !interestingLog.MatchString(line) {
			t.Errorf("should surface: %q", line)
		}
	}
	if interestingLog.MatchString("wg: [v2] [abc] - Sending keepalive packet") {
		t.Error("keepalive spam should be filtered")
	}
}
