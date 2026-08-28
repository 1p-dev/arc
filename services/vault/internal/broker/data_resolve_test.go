package broker

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"testing"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
	"github.com/agency-agent/easy/native/easy-vault/internal/peer"
	"github.com/agency-agent/easy/native/easy-vault/internal/protocol"
	"github.com/agency-agent/easy/native/easy-vault/internal/wire"
)

func TestDataSocketResolvesOnlyAnAuthorisedCommandReference(t *testing.T) {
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
	capabilityBytes := []byte("opaque-command-resolve-capability")
	capability := opaque.New(capabilityBytes)
	defer capability.Destroy()
	registration := commandResolveRegistration(now)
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

func commandResolveRegistration(now time.Time) contract.BrokerSessionRegistration {
	created := now.UnixMilli()
	return contract.BrokerSessionRegistration{
		RuntimeUID: 22001,
		Session: contract.UseSession{
			ID: "session-command-resolve", BindingID: "binding-command-resolve", ItemID: "item-command-resolve",
			ItemVersion: 1, PolicyEpoch: 1, BindingRevision: 1,
			PrincipalID: "agent-command-resolve", RuntimeIdentity: "uid:22001",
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
