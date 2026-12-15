package contract

import (
	"testing"
	"time"
)

func validTokenFreeLinksPolicy() HTTPPolicy {
	return HTTPPolicy{
		Protocol: "http", Transport: "proxy", Scheme: "https",
		Host: "graph.microsoft.com", Port: 443,
		Methods: []string{"GET", "HEAD", "POST"}, PathPrefixes: []string{"/v1.0/me/drive", "/v1.0/drives/"},
		TokenFreeLinks: []HTTPTokenFreeLinkRule{
			{Keys: []string{"@microsoft.graph.downloadUrl", "@content.downloadUrl", "thumbnails"}},
			{Keys: []string{"url"}, OnPathsWith: "/thumbnails"},
		},
		Injection:       HTTPInjection{Type: "bearer"},
		MaxRequestBytes: 1024, MaxResponseBytes: 4096, ResponseMode: "full",
	}
}

func TestHTTPPolicyAcceptsTokenFreeLinkRules(t *testing.T) {
	if err := validTokenFreeLinksPolicy().Validate(); err != nil {
		t.Fatalf("valid token-free link rules were rejected: %v", err)
	}
}

func TestHTTPPolicyRejectsInvalidTokenFreeLinkRules(t *testing.T) {
	cases := map[string]func(policy *HTTPPolicy){
		"empty keys":     func(policy *HTTPPolicy) { policy.TokenFreeLinks[0].Keys = nil },
		"empty key":      func(policy *HTTPPolicy) { policy.TokenFreeLinks[0].Keys = []string{""} },
		"duplicate key":  func(policy *HTTPPolicy) { policy.TokenFreeLinks[0].Keys = []string{"url", "url"} },
		"control in key": func(policy *HTTPPolicy) { policy.TokenFreeLinks[0].Keys = []string{"bad\nkey"} },
		"relative path":  func(policy *HTTPPolicy) { policy.TokenFreeLinks[1].OnPathsWith = "thumbnails" },
		"dot segment":    func(policy *HTTPPolicy) { policy.TokenFreeLinks[1].OnPathsWith = "/../thumbnails" },
		"space in path":  func(policy *HTTPPolicy) { policy.TokenFreeLinks[1].OnPathsWith = "/thumb nails" },
		"too many rules": func(policy *HTTPPolicy) {
			policy.TokenFreeLinks = make([]HTTPTokenFreeLinkRule, MaxTokenFreeLinkRules+1)
			for index := range policy.TokenFreeLinks {
				policy.TokenFreeLinks[index] = HTTPTokenFreeLinkRule{Keys: []string{"url"}}
			}
		},
	}
	for name, mutate := range cases {
		policy := validTokenFreeLinksPolicy()
		mutate(&policy)
		if err := policy.Validate(); err == nil {
			t.Fatalf("%s: invalid token-free link rule was accepted", name)
		}
	}
}

func TestCommandPolicyRejectsTokenFreeLinkRules(t *testing.T) {
	policy := HTTPPolicy{
		Protocol:       CommandProtocol,
		TokenFreeLinks: []HTTPTokenFreeLinkRule{{Keys: []string{"@microsoft.graph.downloadUrl"}}},
	}
	if err := policy.ValidateCommand(); err == nil {
		t.Fatal("command policy with token-free link rules was accepted")
	}
}

func TestCloneBrokerRegistrationDeepCopiesTokenFreeLinkRules(t *testing.T) {
	nowMs := time.Now().UnixMilli()
	registration := BrokerSessionRegistration{
		Session: UseSession{
			ID: "session", BindingID: "binding", ItemID: "item", ItemVersion: 1, PolicyEpoch: 1,
			BindingRevision: 1, PrincipalID: "principal", RuntimeIdentity: "uid:20001",
			Consumer: "onedrive", Purpose: "purpose", CreatedAt: nowMs, LastUsedAt: nowMs,
			IdleExpiresAt: nowMs + 60_000, ExpiresAt: nowMs + 60_000,
		},
		Binding: UseBinding{
			ID: "binding", ItemID: "item", CreatedItemVersion: 1, PolicyEpoch: 1, Revision: 1,
			PrincipalType: "agent", PrincipalID: "principal", Consumer: "onedrive", Purpose: "purpose",
			Policy: validTokenFreeLinksPolicy(), Limits: UseLimits{MaxConcurrentRequests: 1},
			IdleTimeoutMs: 60_000, AbsoluteTimeoutMs: 60_000, CreatedAt: nowMs,
		},
		RuntimeUID: 20001,
	}
	cloned := CloneBrokerRegistration(registration)
	cloned.Binding.Policy.TokenFreeLinks[0].Keys[0] = "MUTATED"
	if registration.Binding.Policy.TokenFreeLinks[0].Keys[0] != "@microsoft.graph.downloadUrl" {
		t.Fatal("clone shared tokenFreeLinks key slices with its source")
	}
}
