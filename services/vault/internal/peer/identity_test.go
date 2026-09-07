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

// The single-user model (2026-09-07): the gateway registers every broker
// session for its own uid, which is also a control peer. Runtime validation
// asks only that the data-socket peer be the registered, non-root uid, so a
// session registered for the gateway's uid is served to the gateway's
// children exactly as one registered for a dedicated runtime uid was.
func TestRuntimePeerMayBeTheGatewaysOwnUID(t *testing.T) {
	const gatewayUID = 1000
	allowed := map[uint32]struct{}{gatewayUID: {}}
	if err := ValidateControl(Identity{UID: gatewayUID, Verified: true}, allowed); err != nil {
		t.Fatalf("gateway control peer rejected: %v", err)
	}
	if err := ValidateRuntime(Identity{UID: gatewayUID, Verified: true}, gatewayUID); err != nil {
		t.Fatalf("runtime peer with the gateway's own uid rejected: %v", err)
	}
	if err := ValidateRuntime(Identity{UID: gatewayUID + 1, Verified: true}, gatewayUID); !errors.Is(err, ErrDenied) {
		t.Fatalf("another uid accepted for a session registered to the gateway: %v", err)
	}
	if err := ValidateRuntime(Identity{UID: 0, Verified: true}, 0); !errors.Is(err, ErrDenied) {
		t.Fatalf("a root registration accepted: %v", err)
	}
}
