package broker

import (
	"crypto/x509"
	"encoding/pem"
	"testing"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
)

func TestCompatibilityProxyCertificateStartsWithTheSessionAfterLongBrokerUptime(t *testing.T) {
	brokerStartedAt := time.Date(2026, time.January, 1, 12, 0, 0, 0, time.UTC)
	now := brokerStartedAt
	server, err := New(Config{
		ControlSocket: "control.sock",
		DataSocket:    "data.sock",
		ControlUIDs:   map[uint32]struct{}{1000: {}},
		Now:           func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	now = now.Add(25 * time.Hour)
	registration := compatibilityProxyRegistration(now)
	capability := opaque.New([]byte("compatibility-proxy-capability"))
	defer capability.Destroy()
	if err := server.sessions.RegisterBroker(registration, capability); err != nil {
		t.Fatalf("register proxy session: %v", err)
	}

	endpoint, err := server.startProxy(capability, registration.RuntimeUID)
	if err != nil {
		t.Fatal(err)
	}
	defer server.closeProxies(registration.Session.ID)

	block, _ := pem.Decode(endpoint.CACertPEM)
	if block == nil || block.Type != "CERTIFICATE" {
		t.Fatal("proxy endpoint did not return a public CA certificate")
	}
	certificate, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	if now.Before(certificate.NotBefore) || !now.Before(certificate.NotAfter) {
		t.Fatalf("proxy CA is not valid at session start after 25 hours of broker uptime: %s to %s", certificate.NotBefore, certificate.NotAfter)
	}
	wantExpiry := time.UnixMilli(registration.Session.ExpiresAt).Add(time.Minute)
	if !certificate.NotAfter.Equal(wantExpiry) {
		t.Fatalf("proxy CA expiry=%s, want session expiry grace %s", certificate.NotAfter, wantExpiry)
	}
}

func compatibilityProxyRegistration(now time.Time) contract.BrokerSessionRegistration {
	created := now.UnixMilli()
	return contract.BrokerSessionRegistration{
		RuntimeUID: 22001,
		Session: contract.UseSession{
			ID: "session-compatibility-proxy", BindingID: "binding-compatibility-proxy", ItemID: "item-compatibility-proxy",
			ItemVersion: 1, PolicyEpoch: 1, BindingRevision: 1,
			PrincipalID: "agent-compatibility-proxy", RuntimeIdentity: "uid:22001",
			Consumer: "exec", Purpose: "run a destination-scoped HTTP command",
			CreatedAt: created, LastUsedAt: created, IdleExpiresAt: created + 60_000, ExpiresAt: created + 120_000,
		},
		Binding: contract.UseBinding{
			ID: "binding-compatibility-proxy", ItemID: "item-compatibility-proxy", CreatedItemVersion: 1,
			PolicyEpoch: 1, Revision: 1, PrincipalType: "agent", PrincipalID: "agent-compatibility-proxy",
			Consumer: "exec", Purpose: "run a destination-scoped HTTP command",
			Policy: contract.HTTPPolicy{
				Protocol: "http", Transport: contract.HTTPTransportProxy, Scheme: "https", Host: "api.example.com", Port: 443,
				Methods: []string{"GET"}, PathPrefixes: []string{"/v1/"}, Injection: contract.HTTPInjection{Type: contract.HTTPInjectionBearer},
				MaxRequestBytes: 1024, MaxResponseBytes: 1024, ResponseMode: contract.HTTPResponseFull,
			},
			Limits:        contract.UseLimits{MaxRequests: 10, RequestsPerMinute: 10, MaxConcurrentRequests: 1},
			IdleTimeoutMs: 60_000, AbsoluteTimeoutMs: 120_000, CreatedAt: created,
		},
	}
}
