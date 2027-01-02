package session

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/1p-dev/1p/services/vault/internal/contract"
	"github.com/1p-dev/1p/services/vault/internal/opaque"
)

func registration(now time.Time) contract.BrokerSessionRegistration {
	created := now.UnixMilli()
	return contract.BrokerSessionRegistration{
		RuntimeUID: 22001,
		Session: contract.UseSession{
			ID: "session-1", BindingID: "binding-1", ItemID: "item-1",
			ItemVersion: 3, PolicyEpoch: 4, BindingRevision: 2,
			PrincipalID: "agent-1", RuntimeIdentity: "uid:22001", AgentID: "agent-1",
			ProjectID: "project-1", Consumer: "player-one-request", Purpose: "read billing data",
			CreatedAt: created, LastUsedAt: created, IdleExpiresAt: created + 120_000, ExpiresAt: created + 600_000,
		},
		Binding: contract.UseBinding{
			ID: "binding-1", ItemID: "item-1", CreatedItemVersion: 3,
			PolicyEpoch: 4, Revision: 2, ProjectID: "project-1",
			PrincipalType: "agent", PrincipalID: "agent-1", Consumer: "player-one-request", Purpose: "read billing data",
			Policy: contract.HTTPPolicy{
				Protocol: "http", Transport: "structured", Scheme: "https", Host: "api.example.com", Port: 443,
				Methods: []string{"GET"}, PathPrefixes: []string{"/v1/"},
				Injection:       contract.HTTPInjection{Type: "bearer"},
				MaxRequestBytes: 1024, MaxResponseBytes: 4096, ResponseMode: "full",
			},
			Limits:        contract.UseLimits{MaxRequests: 2, RequestsPerMinute: 2, MaxConcurrentRequests: 1},
			IdleTimeoutMs: 120_000, AbsoluteTimeoutMs: 600_000, CreatedAt: created,
		},
	}
}

func TestSessionBindsOpaqueCapabilityToRuntimeUIDAndPolicy(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	store := NewStore(Options{Now: func() time.Time { return now }})
	capability := opaque.New([]byte("vault-session:opaque-capability"))
	defer capability.Destroy()
	if err := store.RegisterBroker(registration(now), capability); err != nil {
		t.Fatalf("register: %v", err)
	}

	wrong := opaque.New([]byte("vault-session:wrong-capability"))
	defer wrong.Destroy()
	if _, err := store.AcquireOpaque(wrong, 22001); !errors.Is(err, ErrInvalidSession) {
		t.Fatalf("wrong capability accepted: %v", err)
	}
	if _, err := store.AcquireOpaque(capability, 22002); !errors.Is(err, ErrInvalidSession) {
		t.Fatalf("wrong runtime UID accepted: %v", err)
	}
	lease, err := store.AcquireOpaque(capability, 22001)
	if err != nil {
		t.Fatalf("acquire: %v", err)
	}
	registered, ok := lease.BrokerRegistration()
	if !ok {
		t.Fatal("broker registration missing from lease")
	}
	if registered.Session.PolicyEpoch != 4 || registered.Session.BindingRevision != 2 || registered.Binding.Policy.Methods[0] != "GET" {
		t.Fatalf("policy metadata was not pinned: %#v", registered)
	}
	if _, err := store.AcquireOpaque(capability, 22001); !errors.Is(err, ErrConcurrencyLimit) {
		t.Fatalf("concurrency limit not enforced: %v", err)
	}
	lease.Release()
	lease.Release()
}

func TestSessionRevocationExpiryAndRequestLimit(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	store := NewStore(Options{Now: func() time.Time { return now }})
	capability := opaque.New([]byte("vault-session:opaque-capability"))
	defer capability.Destroy()
	if err := store.RegisterBroker(registration(now), capability); err != nil {
		t.Fatal(err)
	}
	for index := 0; index < 2; index++ {
		lease, err := store.AcquireOpaque(capability, 22001)
		if err != nil {
			t.Fatal(err)
		}
		lease.Release()
	}
	if _, err := store.AcquireOpaque(capability, 22001); !errors.Is(err, ErrRequestLimit) {
		t.Fatalf("request limit not enforced: %v", err)
	}
	removed, err := store.Revoke(contract.RevokeRequest{Scope: contract.RevokeBinding, ID: "binding-1"})
	if err != nil || removed != 1 {
		t.Fatalf("revoke: removed=%d err=%v", removed, err)
	}
	if _, err := store.AcquireOpaque(capability, 22001); !errors.Is(err, ErrInvalidSession) {
		t.Fatalf("revoked session accepted: %v", err)
	}

	second := registration(now)
	second.Session.ID = "session-2"
	secondCapability := opaque.New([]byte("vault-session:second-capability"))
	defer secondCapability.Destroy()
	if err := store.RegisterBroker(second, secondCapability); err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Minute)
	if _, err := store.AcquireOpaque(secondCapability, 22001); !errors.Is(err, ErrExpired) || errors.Is(err, ErrInvalidSession) {
		t.Fatalf("idle-expired session returned %v, want ErrExpired", err)
	}
	// Wrong UID still sees the generic invalid error, never whether another UID's capability expired.
	if _, err := store.AcquireOpaque(secondCapability, 22002); !errors.Is(err, ErrInvalidSession) {
		t.Fatalf("wrong UID on expired capability returned %v, want ErrInvalidSession", err)
	}

	// Pruning before AcquireOpaque still reports ErrExpired to the owning UID.
	third := registration(now)
	third.Session.ID = "session-3"
	thirdCapability := opaque.New([]byte("vault-session:third-capability"))
	defer thirdCapability.Destroy()
	if err := store.RegisterBroker(third, thirdCapability); err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Minute)
	if store.Count() != 0 {
		t.Fatal("expired session was not pruned by Count")
	}
	if _, err := store.AcquireOpaque(thirdCapability, 22001); !errors.Is(err, ErrExpired) {
		t.Fatalf("pruned expired session returned %v, want ErrExpired", err)
	}
	// Control-channel teardown clears expired records along with live sessions.
	store.RevokeAll()
	if _, err := store.AcquireOpaque(thirdCapability, 22001); !errors.Is(err, ErrInvalidSession) {
		t.Fatalf("post-RevokeAll capability returned %v, want ErrInvalidSession", err)
	}
}

func TestSessionRegistrationCannotOutliveBindingLimits(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	capability := opaque.New([]byte("vault-session:lifetime-capability"))
	defer capability.Destroy()

	tests := []struct {
		name   string
		mutate func(*contract.BrokerSessionRegistration)
	}{
		{
			name: "absolute timeout",
			mutate: func(value *contract.BrokerSessionRegistration) {
				value.Session.ExpiresAt++
			},
		},
		{
			name: "idle timeout",
			mutate: func(value *contract.BrokerSessionRegistration) {
				value.Session.IdleExpiresAt++
			},
		},
		{
			name: "future creation",
			mutate: func(value *contract.BrokerSessionRegistration) {
				delta := int64(31_000)
				value.Session.CreatedAt += delta
				value.Session.LastUsedAt += delta
				value.Session.IdleExpiresAt += delta
				value.Session.ExpiresAt += delta
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			value := registration(now)
			test.mutate(&value)
			store := NewStore(Options{Now: func() time.Time { return now }})
			if err := store.RegisterBroker(value, capability); err == nil {
				t.Fatal("invalid lifetime was accepted")
			}
		})
	}
}

func TestSessionAcceptsMinimalCommandReplacementPolicy(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	value := registration(now)
	value.Binding.Policy = contract.HTTPPolicy{Protocol: contract.CommandProtocol}
	capability := opaque.New([]byte("vault-session:command-capability"))
	defer capability.Destroy()
	store := NewStore(Options{Now: func() time.Time { return now }})
	if err := store.RegisterBroker(value, capability); err != nil {
		t.Fatalf("register command policy: %v", err)
	}

	invalid := registration(now)
	invalid.Session.ID = "session-invalid-command"
	invalid.Binding.ID = "binding-invalid-command"
	invalid.Session.BindingID = invalid.Binding.ID
	invalid.Binding.Policy = contract.HTTPPolicy{Protocol: contract.CommandProtocol, Host: "unexpected.example"}
	otherCapability := opaque.New([]byte("vault-session:invalid-command-capability"))
	defer otherCapability.Destroy()
	if err := store.RegisterBroker(invalid, otherCapability); err == nil {
		t.Fatal("command policy with HTTP fields was accepted")
	}
}

func TestSessionExpiredRecordBoundEvictsOldestAndReRegisterClearsOrder(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	store := NewStore(Options{Now: func() time.Time { return now }})

	expireOne := func(label string, capValue string) *opaque.Bytes {
		t.Helper()
		value := registration(now)
		value.Session.ID = "session-" + label
		capBytes := opaque.New([]byte(capValue))
		if err := store.RegisterBroker(value, capBytes); err != nil {
			t.Fatalf("register %s: %v", label, err)
		}
		now = now.Add(2 * time.Minute)
		if store.Count() != 0 {
			t.Fatalf("session %s was not pruned on expiry", label)
		}
		return capBytes
	}

	// Fill past maxExpiredRecords so the earliest entries are evicted FIFO.
	caps := make([]*opaque.Bytes, 0, maxExpiredRecords+2)
	defer func() {
		for _, capBytes := range caps {
			capBytes.Destroy()
		}
	}()
	for index := 0; index < maxExpiredRecords+2; index++ {
		caps = append(caps, expireOne(
			fmt.Sprintf("bound-%04d", index),
			fmt.Sprintf("vault-session:bound-capability-%04d", index),
		))
	}
	for index := 0; index < 2; index++ {
		if _, err := store.AcquireOpaque(caps[index], 22001); !errors.Is(err, ErrInvalidCapability) || errors.Is(err, ErrExpired) {
			t.Fatalf("evicted capability %d returned %v, want ErrInvalidCapability", index, err)
		}
	}
	for _, index := range []int{2, maxExpiredRecords + 1} {
		if _, err := store.AcquireOpaque(caps[index], 22001); !errors.Is(err, ErrExpired) {
			t.Fatalf("retained expired capability %d returned %v, want ErrExpired", index, err)
		}
	}

	// Re-registering a previously expired capability (index 3, not at the front of the
	// FIFO) must remove its old expiredOrder slot so a later eviction drops index 2
	// rather than deleting the newly re-expired record early.
	reused := caps[3]
	reusedReg := registration(now)
	reusedReg.Session.ID = "session-reused"
	if err := store.RegisterBroker(reusedReg, reused); err != nil {
		t.Fatalf("re-register: %v", err)
	}
	now = now.Add(2 * time.Minute)
	if store.Count() != 0 {
		t.Fatal("reused session was not pruned on expiry")
	}
	extra := expireOne("after-reuse", "vault-session:after-reuse-capability")
	defer extra.Destroy()
	if _, err := store.AcquireOpaque(reused, 22001); !errors.Is(err, ErrExpired) {
		t.Fatalf("re-registered expired capability returned %v, want ErrExpired", err)
	}
	if _, err := store.AcquireOpaque(caps[2], 22001); !errors.Is(err, ErrInvalidCapability) || errors.Is(err, ErrExpired) {
		t.Fatalf("evicted capability 2 returned %v, want ErrInvalidCapability", err)
	}
}
