package broker

import (
	"net"
	"testing"
	"time"

	"github.com/1p-dev/1p/services/vault/internal/opaque"
	"github.com/1p-dev/1p/services/vault/internal/protocol"
	"github.com/1p-dev/1p/services/vault/internal/wire"
)

func TestAuthorisationErrorSaysWhetherTheGatewayRefusedOrCouldNotBeAsked(t *testing.T) {
	server := &Server{config: Config{ProtocolLimits: protocol.DefaultLimits()}}
	for _, test := range []struct {
		err  error
		code string
	}{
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
