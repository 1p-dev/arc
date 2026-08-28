package opaque

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"sync"
)

var ErrDestroyed = errors.New("opaque bytes have been destroyed")

// Bytes owns sensitive bytes without exposing them through formatting or JSON.
// Call Destroy as soon as the operation finishes.
type Bytes struct {
	mu        sync.Mutex
	data      []byte
	destroyed bool
}

func New(value []byte) *Bytes {
	return &Bytes{data: append([]byte(nil), value...)}
}

// Take transfers ownership of value to the returned container. The caller must
// discard its slice reference immediately.
func Take(value []byte) *Bytes {
	return &Bytes{data: value}
}

func (b *Bytes) Len() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.destroyed {
		return 0
	}
	return len(b.data)
}

func (b *Bytes) SHA256() ([32]byte, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.destroyed {
		return [32]byte{}, ErrDestroyed
	}
	return sha256.Sum256(b.data), nil
}

// Use gives callback temporary access to the owned buffer. The buffer must not
// be retained after callback returns.
func (b *Bytes) Use(callback func([]byte) error) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.destroyed {
		return ErrDestroyed
	}
	return callback(b.data)
}

func (b *Bytes) Destroy() {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.destroyed {
		return
	}
	clear(b.data)
	b.data = nil
	b.destroyed = true
}

func (b *Bytes) String() string   { return "[redacted]" }
func (b *Bytes) GoString() string { return "[redacted]" }

func (b *Bytes) Format(state fmt.State, _ rune) {
	_, _ = io.WriteString(state, "[redacted]")
}

func (b *Bytes) MarshalJSON() ([]byte, error) {
	return nil, errors.New("opaque bytes cannot be encoded as JSON")
}

func (b *Bytes) MarshalText() ([]byte, error) {
	return nil, errors.New("opaque bytes cannot be encoded as text")
}
