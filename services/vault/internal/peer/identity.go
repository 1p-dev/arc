package peer

import (
	"errors"
	"fmt"
	"net"
)

var (
	ErrUnsupported = errors.New("peer credentials are unsupported on this platform")
	ErrDenied      = errors.New("peer identity is not authorised")
)

type Identity struct {
	PID      int32
	UID      uint32
	GID      uint32
	Verified bool
}

type Source func(net.Conn) (Identity, error)

type OSReader struct{}

func (OSReader) Read(connection net.Conn) (Identity, error) {
	return FromConn(connection)
}

func ValidateControl(identity Identity, allowedUIDs map[uint32]struct{}) error {
	if !identity.Verified || identity.UID == 0 {
		return fmt.Errorf("%w: root control peers are not accepted", ErrDenied)
	}
	if _, allowed := allowedUIDs[identity.UID]; !allowed {
		return ErrDenied
	}
	return nil
}

func ValidateRuntime(identity Identity, expectedUID uint32) error {
	if !identity.Verified || identity.UID == 0 || expectedUID == 0 || identity.UID != expectedUID {
		return ErrDenied
	}
	return nil
}
