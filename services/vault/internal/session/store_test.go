package session

import (
	"errors"
	"testing"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
)

func registration(now time.Time) contract.BrokerSessionRegistration {
	created := now.UnixMilli()
	return contract.BrokerSessionRegistration{
		RuntimeUID: 22001,
		Session: contract.UseSession{
			ID: "session-1", BindingID: "binding-1", ItemID: "item-1",
			ItemVersion: 3, PolicyEpoch: 4, BindingRevision: 2,
			PrincipalID: "agent-1", RuntimeIdentity: "uid:22001", AgentID: "agent-1",
			ProjectID: "project-1", Consumer: "easy-request", Purpose: "read billing data",
			CreatedAt: created, LastUsedAt: created, IdleExpiresAt: created + 120_000, ExpiresAt: created + 600_000,
		},
		Binding: contract.UseBinding{
			ID: "binding-1", ItemID: "item-1", CreatedItemVersion: 3,
			PolicyEpoch: 4, Revision: 2, ProjectID: "project-1",
			PrincipalType: "agent", PrincipalID: "agent-1", Consumer: "easy-request", Purpose: "read billing data",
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
	if _, err := store.AcquireOpaque(secondCapability, 22001); !errors.Is(err, ErrInvalidSession) {
		t.Fatalf("idle-expired session accepted: %v", err)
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
