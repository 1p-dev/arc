//go:build !linux

package peer

import "net"

func FromConn(net.Conn) (Identity, error) {
	return Identity{}, ErrUnsupported
}

func CurrentUID() (uint32, error) {
	return 0, ErrUnsupported
}
