package rptsnet

import (
	"testing"
)

func TestStartDialerValidation(t *testing.T) {
	if _, err := StartDialer("", "phone", "example.ts.net:47841", "", "", nil); err == nil {
		t.Fatal("expected error when stateDir is empty")
	}
	if _, err := StartDialer(t.TempDir(), "phone", "", "", "", nil); err == nil {
		t.Fatal("expected error when remoteHostPort is empty")
	}
}
