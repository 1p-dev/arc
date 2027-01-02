package broker

import (
	"context"
	"errors"
	"fmt"
	"net"
	"testing"
	"time"

	"github.com/1p-dev/1p/services/vault/internal/opaque"
	"github.com/1p-dev/1p/services/vault/internal/protocol"
	"github.com/1p-dev/1p/services/vault/internal/session"
	"github.com/1p-dev/1p/services/vault/internal/wire"
)

func TestAuthorisationErrorSaysWhetherTheGatewayRefusedOrCouldNotBeAsked(t *testing.T) {
	server := &Server{config: Config{ProtocolLimits: protocol.DefaultLimits()}}
	for _, test := range []struct {
		err  error
		code string
	}{
		{errSessionExpired, "session_expired"},
		{errAuthorisationTimeout, "authorisation_timeout"},
		{errNoControl, "authorisation_unavailable"},
		{errAuthorisation, "authorisation_failed"},
		{errStaleAuthorisation, "authorisation_failed"},
		{nil, "authorisation_failed"},
	} {
		client, broker := net.Pipe()
		_ = client.SetDeadline(time.Now().Add(3 * time.Second))
		go func() {
			server.writeAuthorisationError(broker, 1, test.err)
			_ = broker.Close()
		}()
		frame, err := protocol.ReadFrame(client, protocol.DefaultLimits())
		_ = client.Close()
		if err != nil {
			t.Fatal(err)
		}
		var response wire.Error
		if err := protocol.DecodeJSON(frame, &response); err != nil {
			t.Fatal(err)
		}
		if response.Code != test.code {
			t.Fatalf("%v gave code %q, want %q", test.err, response.Code, test.code)
		}
	}
}

func TestCancelledAuthorisationDestroysDeliveredSecret(t *testing.T) {
	replies := make(chan authorizationReply, 1)
	connection := &controlConnection{pending: map[uint64]chan authorizationReply{7: replies}}
	secret := opaque.New([]byte("operation-secret"))

	if !connection.deliver(7, authorizationReply{secret: secret}) {
		t.Fatal("authorisation reply was not delivered")
	}
	connection.cancelPending(7, replies)
	if secret.Len() != 0 {
		t.Fatal("cancelled authorisation retained secret bytes")
	}
}

func TestControlAuthorizeTranslatesSessionExpiredDenial(t *testing.T) {
	now := time.Unix(1_700_000_000, 0).UTC()
	for _, test := range []struct {
		name       string
		denialCode string
		want       error
	}{
		{name: "expired", denialCode: "session_expired", want: errSessionExpired},
		{name: "denied", denialCode: "authorization_denied", want: errAuthorisation},
	} {
		t.Run(test.name, func(t *testing.T) {
			store := session.NewStore(session.Options{Now: func() time.Time { return now }})
			capability := opaque.New([]byte("opaque-control-authorize-capability"))
			defer capability.Destroy()
			registration := commandResolveRegistration(now, 1000)
			if err := store.RegisterBroker(registration, capability); err != nil {
				t.Fatalf("register: %v", err)
			}
			lease, err := store.AcquireOpaque(capability, 1000)
			if err != nil {
				t.Fatalf("acquire: %v", err)
			}
			defer lease.Release()

			brokerConn, gatewayConn := net.Pipe()
			defer brokerConn.Close()
			defer gatewayConn.Close()
			deadline := time.Now().Add(3 * time.Second)
			_ = brokerConn.SetDeadline(deadline)
			_ = gatewayConn.SetDeadline(deadline)

			limits := protocol.DefaultLimits()
			control := &controlConnection{
				server:  &Server{config: Config{ProtocolLimits: limits}},
				conn:    brokerConn,
				pending: make(map[uint64]chan authorizationReply),
				active:  true,
			}

			gatewayDone := make(chan error, 1)
			go func() {
				requestFrame, readErr := protocol.ReadFrame(gatewayConn, limits)
				if readErr != nil {
					gatewayDone <- readErr
					return
				}
				defer requestFrame.Clear()
				if requestFrame.Kind != protocol.KindAuthorizeRequest {
					gatewayDone <- fmt.Errorf("unexpected frame kind %d", requestFrame.Kind)
					return
				}
				capabilityFrame, readErr := protocol.ReadFrame(gatewayConn, limits)
				if readErr != nil {
					gatewayDone <- readErr
					return
				}
				capabilityFrame.Clear()
				if capabilityFrame.Kind != protocol.KindCapability {
					gatewayDone <- fmt.Errorf("unexpected capability frame kind %d", capabilityFrame.Kind)
					return
				}
				result := wire.AuthorizationResult{
					Allowed:         false,
					SessionID:       registration.Session.ID,
					ItemVersion:     registration.Session.ItemVersion,
					PolicyEpoch:     registration.Session.PolicyEpoch,
					BindingRevision: registration.Session.BindingRevision,
					DenialCode:      test.denialCode,
				}
				gatewayDone <- protocol.WriteJSON(gatewayConn, protocol.KindAuthorizeResult, requestFrame.StreamID, result, limits)
			}()

			controlDone := make(chan error, 1)
			go func() {
				response, readErr := protocol.ReadFrame(brokerConn, limits)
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

			secret, err := control.authorize(context.Background(), lease, capability)
			if secret != nil {
				secret.Destroy()
				t.Fatal("denied authorisation returned secret material")
			}
			if !errors.Is(err, test.want) {
				t.Fatalf("authorize(%q) error = %v, want %v", test.denialCode, err, test.want)
			}
			if err := <-gatewayDone; err != nil {
				t.Fatal(err)
			}
			if err := <-controlDone; err != nil {
				t.Fatal(err)
			}
		})
	}
}
