package rptsnet

import (
	"path/filepath"
	"testing"

	"tailscale.com/logpolicy"
	"tailscale.com/net/netmon"
)

type fakeInterfaceProvider struct {
	spec string
}

func (f fakeInterfaceProvider) GetInterfaces() string { return f.spec }

func TestStartDialerValidation(t *testing.T) {
	if _, err := StartDialer("", "phone", "example.ts.net:47841", "", "", nil); err == nil {
		t.Fatal("expected error when stateDir is empty")
	}
	if _, err := StartDialer(t.TempDir(), "phone", "", "", "", nil); err == nil {
		t.Fatal("expected error when remoteHostPort is empty")
	}
}

func TestParseAndRegisterInterfacesProvider(t *testing.T) {
	spec := "wlan0|3|1500|up,broadcast,multicast|192.168.0.42/24,fe80::1%wlan0/64\n" +
		"lo|1|65536|up,loopback|127.0.0.1/8,::1/128\n" +
		"badline\n"
	ifaces := parseInterfacesSpec(spec)
	if len(ifaces) != 2 {
		t.Fatalf("expected 2 interfaces, got %d", len(ifaces))
	}
	if ifaces[0].Name != "wlan0" || !ifaces[0].IsUp() || ifaces[0].IsLoopback() {
		t.Fatalf("unexpected wlan0 metadata: %+v", ifaces[0].Interface)
	}
	addrs, err := ifaces[0].Addrs()
	if err != nil || len(addrs) != 2 {
		t.Fatalf("expected 2 addrs on wlan0, got %d (err=%v)", len(addrs), err)
	}
	if addrs[0].String() != "192.168.0.42/24" {
		t.Fatalf("unexpected IPv4 CIDR: %s", addrs[0].String())
	}

	SetInterfacesProvider(fakeInterfaceProvider{spec: spec})
	t.Cleanup(func() { SetInterfacesProvider(nil) })

	list, err := netmon.GetInterfaceList()
	if err != nil {
		t.Fatalf("netmon.GetInterfaceList failed: %v", err)
	}
	if len(list) != 2 || list[0].Name != "wlan0" {
		t.Fatalf("expected registered provider interfaces, got %+v", list)
	}
}

func TestEnsureMobileEnvProvidesLogpolicyLogsDir(t *testing.T) {
	t.Setenv("TS_LOGS_DIR", "")
	t.Setenv("TMPDIR", "")
	t.Setenv("HOME", "")
	t.Setenv("XDG_CACHE_HOME", "")
	t.Setenv("XDG_CONFIG_HOME", "")

	stateDir := t.TempDir()
	if err := ensureMobileEnv(stateDir); err != nil {
		t.Fatalf("ensureMobileEnv failed: %v", err)
	}

	wantLogsDir := filepath.Join(stateDir, "logs")
	gotLogsDir := logpolicy.LogsDir(func(string, ...any) {})
	if gotLogsDir != wantLogsDir {
		t.Fatalf("expected logpolicy.LogsDir()=%q, got %q", wantLogsDir, gotLogsDir)
	}
}
