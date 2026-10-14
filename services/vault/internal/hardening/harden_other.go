//go:build !linux

package hardening

import "github.com/1p-dev/1p/services/vault/internal/peer"

func Apply() error {
	return peer.ErrUnsupported
}
