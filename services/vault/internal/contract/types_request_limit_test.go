package contract

import "testing"

// #578. The request ceiling was 16 MiB while the compatibility proxy buffered
// the whole body in memory; that buffer is gone, so the ceiling is a policy
// choice and is raised to accommodate the single-request Drive uploads gws
// sends. These pin the ceiling's value, so a future tightening fails here
// rather than surfacing as a customer's 413.

func TestHTTPPolicyRequestCeilingIs256MiB(t *testing.T) {
	if MaxRequestBytes != 256*1024*1024 {
		t.Fatalf("MaxRequestBytes = %d, want 256 MiB", MaxRequestBytes)
	}
}

func TestHTTPPolicyAcceptsTheFullRequestCeiling(t *testing.T) {
	policy := validPublicTargetPolicy()
	policy.MaxRequestBytes = MaxRequestBytes
	if err := policy.Validate(); err != nil {
		t.Fatalf("a policy at the ceiling was rejected: %v", err)
	}
}

func TestHTTPPolicyRejectsARequestLimitAboveTheCeiling(t *testing.T) {
	policy := validPublicTargetPolicy()
	policy.MaxRequestBytes = MaxRequestBytes + 1
	if err := policy.Validate(); err == nil {
		t.Fatal("a policy above the ceiling was accepted")
	}
}
