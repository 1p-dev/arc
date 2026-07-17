package peer

import (
	"errors"
	"testing"
)

func TestPeerValidationRequiresExactNonRootUID(t *testing.T) {
	allowed := map[uint32]struct{}{1000: {}}
	if err := ValidateControl(Identity{UID: 0, Verified: true}, allowed); !errors.Is(err, ErrDenied) {
		t.Fatalf("root control peer accepted: %v", err)
	}
	if err := ValidateControl(Identity{UID: 1001, Verified: true}, allowed); !errors.Is(err, ErrDenied) {
		t.Fatalf("unknown control peer accepted: %v", err)
	}
	if err := ValidateControl(Identity{UID: 1000}, allowed); !errors.Is(err, ErrDenied) {
		t.Fatalf("unverified control peer accepted: %v", err)
	}
	if err := ValidateControl(Identity{UID: 1000, Verified: true}, allowed); err != nil {
		t.Fatalf("allowed control peer rejected: %v", err)
	}
	if err := ValidateRuntime(Identity{UID: 22002, Verified: true}, 22001); !errors.Is(err, ErrDenied) {
		t.Fatalf("wrong runtime peer accepted: %v", err)
	}
	if err := ValidateRuntime(Identity{UID: 22001}, 22001); !errors.Is(err, ErrDenied) {
		t.Fatalf("unverified runtime peer accepted: %v", err)
	}
	if err := ValidateRuntime(Identity{UID: 22001, Verified: true}, 22001); err != nil {
		t.Fatalf("matching runtime peer rejected: %v", err)
	}
}
