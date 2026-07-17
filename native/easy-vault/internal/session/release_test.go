package session

import (
	"errors"
	"testing"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
)

func TestExplicitReleaseRequiresCapabilityUIDAndSessionID(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	store := NewStore(Options{Now: func() time.Time { return now }})
	capability := opaque.New([]byte("opaque-session-capability-for-release"))
	defer capability.Destroy()
	if err := store.RegisterBroker(releaseRegistration(now), capability); err != nil {
		t.Fatalf("register: %v", err)
	}
	if err := store.ReleaseOpaque(capability, 22002, "session-release"); !errors.Is(err, ErrInvalidSession) {
		t.Fatalf("wrong UID released session: %v", err)
	}
	if err := store.ReleaseOpaque(capability, 22001, "other-session"); !errors.Is(err, ErrInvalidSession) {
		t.Fatalf("wrong session ID released session: %v", err)
	}
	if store.Count() != 1 {
		t.Fatal("failed release changed the session store")
	}
	if err := store.ReleaseOpaque(capability, 22001, "session-release"); err != nil {
		t.Fatalf("release: %v", err)
	}
	if store.Count() != 0 {
		t.Fatal("released session remains registered")
	}
	if _, err := store.AcquireOpaque(capability, 22001); !errors.Is(err, ErrInvalidSession) {
		t.Fatalf("released capability was accepted: %v", err)
	}
}

func releaseRegistration(now time.Time) contract.BrokerSessionRegistration {
	created := now.UnixMilli()
	return contract.BrokerSessionRegistration{
		RuntimeUID: 22001,
		Session: contract.UseSession{
			ID: "session-release", BindingID: "binding-release", ItemID: "item-release",
			ItemVersion: 1, PolicyEpoch: 1, BindingRevision: 1,
			PrincipalID: "agent-release", RuntimeIdentity: "uid:22001",
			Consumer: "easy-request", Purpose: "release test",
			CreatedAt: created, LastUsedAt: created, IdleExpiresAt: created + 60_000, ExpiresAt: created + 120_000,
		},
		Binding: contract.UseBinding{
			ID: "binding-release", ItemID: "item-release", CreatedItemVersion: 1,
			PolicyEpoch: 1, Revision: 1, PrincipalType: "agent", PrincipalID: "agent-release",
			Consumer: "easy-request", Purpose: "release test",
			Policy: contract.HTTPPolicy{
				Protocol: "http", Transport: "structured", Scheme: "https", Host: "api.example.com", Port: 443,
				Methods: []string{"GET"}, PathPrefixes: []string{"/v1/"},
				Injection: contract.HTTPInjection{Type: "bearer"}, MaxRequestBytes: 1024,
				MaxResponseBytes: 4096, ResponseMode: "full",
			},
			Limits: contract.UseLimits{
				MaxRequests: 10, RequestsPerMinute: 10, MaxConcurrentRequests: 1,
			},
			IdleTimeoutMs: 60_000, AbsoluteTimeoutMs: 120_000, CreatedAt: created,
		},
	}
}
