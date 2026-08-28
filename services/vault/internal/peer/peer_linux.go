//go:build linux

package peer

import (
	"errors"
	"net"
	"os"
	"syscall"
)

func FromConn(connection net.Conn) (Identity, error) {
	syscallConnection, ok := connection.(syscall.Conn)
	if !ok {
		return Identity{}, errors.New("connection does not expose a raw descriptor")
	}
	raw, err := syscallConnection.SyscallConn()
	if err != nil {
		return Identity{}, err
	}
	var credentials *syscall.Ucred
	var socketError error
	if err := raw.Control(func(descriptor uintptr) {
		credentials, socketError = syscall.GetsockoptUcred(int(descriptor), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil {
		return Identity{}, err
	}
	if socketError != nil {
		return Identity{}, socketError
	}
	return Identity{PID: credentials.Pid, UID: credentials.Uid, GID: credentials.Gid, Verified: true}, nil
}

func CurrentUID() (uint32, error) {
	return uint32(os.Getuid()), nil
}
