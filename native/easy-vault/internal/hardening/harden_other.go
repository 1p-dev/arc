//go:build !linux

package hardening

import "github.com/agency-agent/easy/native/easy-vault/internal/peer"

func Apply() error {
	return peer.ErrUnsupported
}
