package broker

import (
	"context"
	"net"
	"testing"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
	"github.com/agency-agent/easy/native/easy-vault/internal/peer"
	"github.com/agency-agent/easy/native/easy-vault/internal/protocol"
	"github.com/agency-agent/easy/native/easy-vault/internal/wire"
)

func TestDataSocketExplicitReleaseRevokesSession(t *testing.T) {
	now := time.Now().UTC()
	server, err := New(Config{
		ControlSocket: "control.sock", DataSocket: "data.sock",
		ControlUIDs: map[uint32]struct{}{1000: {}},
		PeerSource: func(net.Conn) (peer.Identity, error) {
			return peer.Identity{UID: 22001, Verified: true}, nil
		},
		Now: time.Now,
	})
	if err != nil {
		t.Fatal(err)
	}
	capabilityBytes := []byte("opaque-data-release-capability")
	capability := opaque.New(capabilityBytes)
	defer capability.Destroy()
	if err := server.sessions.RegisterBroker(dataReleaseRegistration(now), capability); err != nil {
		t.Fatalf("register: %v", err)
	}
	clientSide, brokerSide := net.Pipe()
	defer clientSide.Close()
	finished := make(chan struct{})
	go func() {
		server.handleData(context.Background(), brokerSide)
		_ = brokerSide.Close()
		close(finished)
	}()

	const streamID uint64 = 1
	limits := protocol.DefaultLimits()
	if err := protocol.WriteJSON(clientSide, protocol.KindReleaseSession, streamID, wire.ReleaseSessionRequest{
		SessionID: "session-data-release",
	}, limits); err != nil {
		t.Fatal(err)
	}
	if err := protocol.WriteFrame(clientSide, protocol.Frame{
		Kind: protocol.KindCapability, StreamID: streamID, Payload: capabilityBytes,
	}, limits); err != nil {
		t.Fatal(err)
	}
	response, err := protocol.ReadFrame(clientSide, limits)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Clear()
	var acknowledgement wire.Acknowledgement
	if response.Kind != protocol.KindAck || protocol.DecodeJSON(response, &acknowledgement) != nil ||
		!acknowledgement.OK || acknowledgement.Affected != 1 {
		t.Fatalf("unexpected release response: %s", response)
	}
	<-finished
	if server.sessions.Count() != 0 {
		t.Fatal("released session remains available to the broker")
	}
}

func dataReleaseRegistration(now time.Time) contract.BrokerSessionRegistration {
	created := now.UnixMilli()
	return contract.BrokerSessionRegistration{
		RuntimeUID: 22001,
		Session: contract.UseSession{
			ID: "session-data-release", BindingID: "binding-data-release", ItemID: "item-data-release",
			ItemVersion: 1, PolicyEpoch: 1, BindingRevision: 1,
			PrincipalID: "agent-data-release", RuntimeIdentity: "uid:22001",
			Consumer: "easy-request", Purpose: "data release test",
			CreatedAt: created, LastUsedAt: created, IdleExpiresAt: created + 60_000, ExpiresAt: created + 120_000,
		},
		Binding: contract.UseBinding{
			ID: "binding-data-release", ItemID: "item-data-release", CreatedItemVersion: 1,
			PolicyEpoch: 1, Revision: 1, PrincipalType: "agent", PrincipalID: "agent-data-release",
			Consumer: "easy-request", Purpose: "data release test",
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
