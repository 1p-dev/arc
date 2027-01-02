package broker

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"testing"
	"time"

	"github.com/1p-dev/1p/services/vault/internal/contract"
	"github.com/1p-dev/1p/services/vault/internal/opaque"
	"github.com/1p-dev/1p/services/vault/internal/peer"
	"github.com/1p-dev/1p/services/vault/internal/protocol"
	"github.com/1p-dev/1p/services/vault/internal/wire"
)

func TestDataSocketResolvesOnlyAnAuthorisedCommandReference(t *testing.T) {
	resolveCommandReferenceThroughDataSocket(t, 22001)
}

// The single-user model (2026-09-07): the gateway registers sessions for its
// own uid, which is also the control uid. The data socket must serve such a
// session to a peer carrying that uid end to end, exactly as it serves a
// session registered for a dedicated runtime uid; nothing in the control
// allowlist or the runtime check excludes the gateway's own identity.
func TestDataSocketServesASessionRegisteredForTheGatewaysOwnUID(t *testing.T) {
	resolveCommandReferenceThroughDataSocket(t, 1000)
}

// Registers a command-resolve session for runtimeUID, connects a data-socket
// peer with that uid, and drives one authorised resolve through the control
// connection to the gateway.
func resolveCommandReferenceThroughDataSocket(t *testing.T, runtimeUID uint32) {
	t.Helper()
	now := time.Now().UTC()
	server, err := New(Config{
		ControlSocket: "control.sock", DataSocket: "data.sock",
		ControlUIDs: map[uint32]struct{}{1000: {}},
		PeerSource: func(net.Conn) (peer.Identity, error) {
			return peer.Identity{UID: runtimeUID, Verified: true}, nil
		},
		Now: time.Now,
	})
	if err != nil {
		t.Fatal(err)
	}
	capabilityBytes := []byte("opaque-command-resolve-capability")
	capability := opaque.New(capabilityBytes)
	defer capability.Destroy()
	registration := commandResolveRegistration(now, runtimeUID)
	if err := server.sessions.RegisterBroker(registration, capability); err != nil {
		t.Fatalf("register: %v", err)
	}

	controlBroker, controlGateway := net.Pipe()
	defer controlBroker.Close()
	defer controlGateway.Close()
	deadline := time.Now().Add(3 * time.Second)
	_ = controlBroker.SetDeadline(deadline)
	_ = controlGateway.SetDeadline(deadline)
	control := &controlConnection{
		server: server, conn: controlBroker, pending: make(map[uint64]chan authorizationReply), active: true,
	}
	if err := server.controls.attach(control); err != nil {
		t.Fatal(err)
	}
	gatewayDone := make(chan error, 1)
	go func() {
		requestFrame, readErr := protocol.ReadFrame(controlGateway, protocol.DefaultLimits())
		if readErr != nil {
			gatewayDone <- readErr
			return
		}
		defer requestFrame.Clear()
		var request wire.AuthorizationRequest
		if requestFrame.Kind != protocol.KindAuthorizeRequest || protocol.DecodeJSON(requestFrame, &request) != nil ||
			request.ItemID != registration.Session.ItemID || request.RuntimeIdentity != registration.Session.RuntimeIdentity {
			gatewayDone <- fmt.Errorf("unexpected authorization request")
			return
		}
		capabilityFrame, readErr := protocol.ReadFrame(controlGateway, protocol.DefaultLimits())
		if readErr != nil {
			gatewayDone <- readErr
			return
		}
		defer capabilityFrame.Clear()
		if capabilityFrame.Kind != protocol.KindCapability || !bytes.Equal(capabilityFrame.Payload, capabilityBytes) {
			gatewayDone <- fmt.Errorf("unexpected authorization capability")
			return
		}
		result := wire.AuthorizationResult{
			Allowed: true, SessionID: registration.Session.ID, ItemVersion: registration.Session.ItemVersion,
			PolicyEpoch: registration.Session.PolicyEpoch, BindingRevision: registration.Session.BindingRevision,
		}
		if writeErr := protocol.WriteJSON(controlGateway, protocol.KindAuthorizeResult, requestFrame.StreamID, result, protocol.DefaultLimits()); writeErr != nil {
			gatewayDone <- writeErr
			return
		}
		gatewayDone <- protocol.WriteFrame(controlGateway, protocol.Frame{
			Kind: protocol.KindSecret, StreamID: requestFrame.StreamID, Payload: []byte("resolved-secret-value"),
		}, protocol.DefaultLimits())
	}()
	controlDone := make(chan error, 1)
	go func() {
		response, readErr := protocol.ReadFrame(controlBroker, protocol.DefaultLimits())
		if readErr != nil {
			controlDone <- readErr
			return
		}
		if !control.handleFrame(response) {
			controlDone <- fmt.Errorf("authorization response was rejected")
			return
		}
		controlDone <- nil
	}()

	clientSide, brokerSide := net.Pipe()
	defer clientSide.Close()
	_ = clientSide.SetDeadline(deadline)
	_ = brokerSide.SetDeadline(deadline)
	dataDone := make(chan struct{})
	go func() {
		server.handleData(context.Background(), brokerSide)
		_ = brokerSide.Close()
		close(dataDone)
	}()
	const streamID uint64 = 1
	limits := protocol.DefaultLimits()
	if err := protocol.WriteJSON(clientSide, protocol.KindResolveSecret, streamID, wire.ResolveSecretRequest{ItemID: registration.Session.ItemID}, limits); err != nil {
		t.Fatal(err)
	}
	if err := protocol.WriteFrame(clientSide, protocol.Frame{Kind: protocol.KindCapability, StreamID: streamID, Payload: capabilityBytes}, limits); err != nil {
		t.Fatal(err)
	}
	response, err := protocol.ReadFrame(clientSide, limits)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Clear()
	if response.Kind != protocol.KindSecret || string(response.Payload) != "resolved-secret-value" {
		t.Fatalf("unexpected resolve response: %s", response)
	}
	if err := <-gatewayDone; err != nil {
		t.Fatal(err)
	}
	if err := <-controlDone; err != nil {
		t.Fatal(err)
	}
	<-dataDone
}

func TestDataSocketReportsExpiredSessionDistinctlyFromRevoked(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	server, err := New(Config{
		ControlSocket: "control.sock", DataSocket: "data.sock",
		ControlUIDs: map[uint32]struct{}{1000: {}},
		PeerSource: func(net.Conn) (peer.Identity, error) {
			return peer.Identity{UID: 1000, Verified: true}, nil
		},
		Now: func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	capabilityBytes := []byte("opaque-expired-command-capability")
	capability := opaque.New(capabilityBytes)
	defer capability.Destroy()
	registration := commandResolveRegistration(now, 1000)
	if err := server.sessions.RegisterBroker(registration, capability); err != nil {
		t.Fatalf("register: %v", err)
	}

	// Advance past idle expiry and force a prune before the command asks for its secret.
	now = now.Add(2 * time.Minute)
	if server.sessions.Count() != 0 {
		t.Fatal("expired session was not pruned")
	}

	clientSide, brokerSide := net.Pipe()
	defer clientSide.Close()
	deadline := time.Now().Add(3 * time.Second)
	_ = clientSide.SetDeadline(deadline)
	_ = brokerSide.SetDeadline(deadline)
	dataDone := make(chan struct{})
	go func() {
		server.handleData(context.Background(), brokerSide)
		_ = brokerSide.Close()
		close(dataDone)
	}()
	const streamID uint64 = 1
	limits := protocol.DefaultLimits()
	if err := protocol.WriteJSON(clientSide, protocol.KindResolveSecret, streamID, wire.ResolveSecretRequest{ItemID: registration.Session.ItemID}, limits); err != nil {
		t.Fatal(err)
	}
	if err := protocol.WriteFrame(clientSide, protocol.Frame{Kind: protocol.KindCapability, StreamID: streamID, Payload: capabilityBytes}, limits); err != nil {
		t.Fatal(err)
	}
	response, err := protocol.ReadFrame(clientSide, limits)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Clear()
	var remoteErr wire.Error
	if response.Kind != protocol.KindError || protocol.DecodeJSON(response, &remoteErr) != nil {
		t.Fatalf("unexpected response: %s", response)
	}
	if remoteErr.Code != "session_expired" || remoteErr.Message != "the vault use session has expired" {
		t.Fatalf("got error %q (%q), want session_expired", remoteErr.Code, remoteErr.Message)
	}
	<-dataDone
}

func commandResolveRegistration(now time.Time, runtimeUID uint32) contract.BrokerSessionRegistration {
	created := now.UnixMilli()
	return contract.BrokerSessionRegistration{
		RuntimeUID: runtimeUID,
		Session: contract.UseSession{
			ID: "session-command-resolve", BindingID: "binding-command-resolve", ItemID: "item-command-resolve",
			ItemVersion: 1, PolicyEpoch: 1, BindingRevision: 1,
			PrincipalID: "agent-command-resolve", RuntimeIdentity: fmt.Sprintf("uid:%d", runtimeUID),
			Consumer: "exec", Purpose: "run agent-authored commands with vault references",
			CreatedAt: created, LastUsedAt: created, IdleExpiresAt: created + 60_000, ExpiresAt: created + 120_000,
		},
		Binding: contract.UseBinding{
			ID: "binding-command-resolve", ItemID: "item-command-resolve", CreatedItemVersion: 1,
			PolicyEpoch: 1, Revision: 1, PrincipalType: "agent", PrincipalID: "agent-command-resolve",
			Consumer: "exec", Purpose: "run agent-authored commands with vault references",
			Policy:        contract.HTTPPolicy{Protocol: contract.CommandProtocol},
			Limits:        contract.UseLimits{MaxRequests: 10, RequestsPerMinute: 10, MaxConcurrentRequests: 1},
			IdleTimeoutMs: 60_000, AbsoluteTimeoutMs: 120_000, CreatedAt: created,
		},
	}
}
