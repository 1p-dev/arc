package broker

import (
	"testing"

	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
)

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
