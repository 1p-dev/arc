//go:build linux

package peer

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestOSReaderGetsUnixPeerCredentials(t *testing.T) {
	path := filepath.Join(t.TempDir(), "peer.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	result := make(chan Identity, 1)
	errors := make(chan error, 1)
	go func() {
		connection, acceptErr := listener.Accept()
		if acceptErr != nil {
			errors <- acceptErr
			return
		}
		defer connection.Close()
		identity, readErr := (OSReader{}).Read(connection)
		if readErr != nil {
			errors <- readErr
			return
		}
		result <- identity
	}()

	client, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()

	select {
	case err := <-errors:
		t.Fatal(err)
	case identity := <-result:
		if !identity.Verified || identity.UID != uint32(os.Getuid()) {
			t.Fatalf("unexpected identity: %#v", identity)
		}
	}
}
