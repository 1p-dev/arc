package contract

import (
	"strings"
	"testing"
	"time"
)

func validPublicTargetPolicy() HTTPPolicy {
	return HTTPPolicy{
		Protocol: "http", Transport: "proxy", Scheme: "https",
		Host: "gmail.googleapis.com", Port: 443,
		Methods: []string{"GET", "HEAD", "POST"}, PathPrefixes: []string{"/gmail/v1/"},
		PublicTargets: []HTTPPublicTarget{{
			Host: "www.googleapis.com", Port: 443,
			Methods: []string{"GET", "HEAD"}, PathPrefixes: []string{"/discovery/v1/"},
		}},
		Injection:       HTTPInjection{Type: "bearer"},
		MaxRequestBytes: 1024, MaxResponseBytes: 1024, ResponseMode: "full",
	}
}

func TestHTTPPolicyAcceptsReadOnlyPublicTargets(t *testing.T) {
	if err := validPublicTargetPolicy().Validate(); err != nil {
		t.Fatalf("valid public target was rejected: %v", err)
	}
}

func TestHTTPPolicyRejectsInvalidPublicTargets(t *testing.T) {
	cases := map[string]func(policy *HTTPPolicy){
		"write method":     func(policy *HTTPPolicy) { policy.PublicTargets[0].Methods = []string{"POST"} },
		"no methods":       func(policy *HTTPPolicy) { policy.PublicTargets[0].Methods = nil },
		"duplicate method": func(policy *HTTPPolicy) { policy.PublicTargets[0].Methods = []string{"GET", "GET"} },
		"invalid host":     func(policy *HTTPPolicy) { policy.PublicTargets[0].Host = "Bad Host" },
		"zero port":        func(policy *HTTPPolicy) { policy.PublicTargets[0].Port = 0 },
		"no path prefixes": func(policy *HTTPPolicy) { policy.PublicTargets[0].PathPrefixes = nil },
		"relative prefix":  func(policy *HTTPPolicy) { policy.PublicTargets[0].PathPrefixes = []string{"d/"} },
		"too many targets": func(policy *HTTPPolicy) {
			policy.PublicTargets = make([]HTTPPublicTarget, MaxPublicTargets+1)
			for index := range policy.PublicTargets {
				policy.PublicTargets[index] = validPublicTargetPolicy().PublicTargets[0]
			}
		},
	}
	for name, mutate := range cases {
		policy := validPublicTargetPolicy()
		mutate(&policy)
		if err := policy.Validate(); err == nil {
			t.Fatalf("%s: invalid public target was accepted", name)
		}
	}
}

func TestCommandPolicyRejectsPublicTargets(t *testing.T) {
	policy := HTTPPolicy{Protocol: CommandProtocol, PublicTargets: []HTTPPublicTarget{{
		Host: "www.googleapis.com", Port: 443, Methods: []string{"GET"}, PathPrefixes: []string{"/discovery/v1/"},
	}}}
	if err := policy.ValidateCommand(); err == nil {
		t.Fatal("command policy with public targets was accepted")
	}
}

func TestCloneBrokerRegistrationDeepCopiesPublicTargets(t *testing.T) {
	nowMs := time.Now().UnixMilli()
	registration := BrokerSessionRegistration{
		Session: UseSession{
			ID: "session", BindingID: "binding", ItemID: "item", ItemVersion: 1, PolicyEpoch: 1,
			BindingRevision: 1, PrincipalID: "principal", RuntimeIdentity: "uid:20001",
			Consumer: "consumer", Purpose: "purpose", CreatedAt: nowMs, LastUsedAt: nowMs,
			IdleExpiresAt: nowMs + 60_000, ExpiresAt: nowMs + 60_000,
		},
		Binding: UseBinding{
			ID: "binding", ItemID: "item", CreatedItemVersion: 1, PolicyEpoch: 1, Revision: 1,
			PrincipalType: "agent", PrincipalID: "principal", Consumer: "consumer", Purpose: "purpose",
			Policy: validPublicTargetPolicy(), Limits: UseLimits{MaxConcurrentRequests: 1},
			IdleTimeoutMs: 60_000, AbsoluteTimeoutMs: 60_000, CreatedAt: nowMs,
		},
		RuntimeUID: 20001,
	}
	cloned := CloneBrokerRegistration(registration)
	cloned.Binding.Policy.PublicTargets[0].Methods[0] = "MUTATED"
	cloned.Binding.Policy.PublicTargets[0].PathPrefixes[0] = "/mutated/"
	original := registration.Binding.Policy.PublicTargets[0]
	if original.Methods[0] != "GET" || !strings.HasPrefix(original.PathPrefixes[0], "/discovery/") {
		t.Fatal("clone shared public target slices with its source")
	}
}
