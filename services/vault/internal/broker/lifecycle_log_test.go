package broker

import (
	"bytes"
	"context"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
	"github.com/agency-agent/easy/native/easy-vault/internal/peer"
	"github.com/agency-agent/easy/native/easy-vault/internal/protocol"
	"github.com/agency-agent/easy/native/easy-vault/internal/wire"
)

// TestSessionLifecycleReachesTheLog opens a session and releases it over the
// data socket, and pins the two records the broker writes for it. Before this,
// the broker wrote nothing at all and a session's open and close could not be
// read on the host (`journalctl -u easy-vault` was empty across three mediated
// commands). The exact keys are the contract a host census greps.
func TestSessionLifecycleReachesTheLog(t *testing.T) {
	clock := &steppedClock{at: time.UnixMilli(1_757_000_000_000).UTC()}
	log := &syncBuffer{}
	server, err := New(Config{
		ControlSocket: "control.sock", DataSocket: "data.sock",
		ControlUIDs: map[uint32]struct{}{1000: {}},
		PeerSource: func(net.Conn) (peer.Identity, error) {
			return peer.Identity{UID: 22001, Verified: true}, nil
		},
		Now: clock.now, Log: log,
	})
	if err != nil {
		t.Fatal(err)
	}

	capabilityBytes := []byte("opaque-lifecycle-capability")
	capability := opaque.New(capabilityBytes)
	defer capability.Destroy()
	if err := server.sessions.RegisterBroker(lifecycleRegistration(clock.at), capability); err != nil {
		t.Fatalf("register: %v", err)
	}
	clock.advance(1500 * time.Millisecond)

	clientSide, brokerSide := net.Pipe()
	defer clientSide.Close()
	finished := make(chan struct{})
	go func() {
		server.handleData(context.Background(), brokerSide)
		_ = brokerSide.Close()
		close(finished)
	}()

	const streamID uint64 = 1
	limits := protocol.DefaultLimits()
	if err := protocol.WriteJSON(clientSide, protocol.KindReleaseSession, streamID, wire.ReleaseSessionRequest{
		SessionID: "session-lifecycle",
	}, limits); err != nil {
		t.Fatal(err)
	}
	if err := protocol.WriteFrame(clientSide, protocol.Frame{
		Kind: protocol.KindCapability, StreamID: streamID, Payload: capabilityBytes,
	}, limits); err != nil {
		t.Fatal(err)
	}
	response, err := protocol.ReadFrame(clientSide, limits)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Clear()
	var acknowledgement wire.Acknowledgement
	if response.Kind != protocol.KindAck || protocol.DecodeJSON(response, &acknowledgement) != nil || !acknowledgement.OK {
		t.Fatalf("unexpected release response: %s", response)
	}
	<-finished

	want := []string{
		"vault-session event=open session=session-lifecycle agent=agent-lifecycle " +
			"project=project-lifecycle item=item-lifecycle binding=binding-lifecycle uid=22001",
		"vault-session event=close session=session-lifecycle agent=agent-lifecycle " +
			"project=project-lifecycle item=item-lifecycle binding=binding-lifecycle uid=22001 " +
			"outcome=released duration_ms=1500",
	}
	got := log.lines()
	if len(got) != len(want) {
		t.Fatalf("expected %d lifecycle records, got %d:\n%s", len(want), len(got), log.String())
	}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("lifecycle record %d:\n got %q\nwant %q", index, got[index], want[index])
		}
	}
}

// TestSessionLifecycleLogCarriesNoSecret pins that neither record names the
// secret, its length or the item's title, whatever the session was minted for.
func TestSessionLifecycleLogCarriesNoSecret(t *testing.T) {
	clock := &steppedClock{at: time.UnixMilli(1_757_000_000_000).UTC()}
	log := &syncBuffer{}
	server, err := New(Config{
		ControlSocket: "control.sock", DataSocket: "data.sock",
		ControlUIDs: map[uint32]struct{}{1000: {}},
		Now:         clock.now, Log: log,
	})
	if err != nil {
		t.Fatal(err)
	}

	registration := lifecycleRegistration(clock.at)
	registration.Session.Purpose = "read the Stripe live key"
	registration.Binding.Purpose = registration.Session.Purpose
	capability := opaque.New([]byte("opaque-lifecycle-secret-capability"))
	defer capability.Destroy()
	if err := server.sessions.RegisterBroker(registration, capability); err != nil {
		t.Fatalf("register: %v", err)
	}
	server.sessions.RevokeAll()

	for _, forbidden := range []string{"Stripe", "live key", "opaque-lifecycle-secret-capability", "purpose"} {
		if bytes.Contains(log.Bytes(), []byte(forbidden)) {
			t.Fatalf("lifecycle records leaked %q:\n%s", forbidden, log.String())
		}
	}
}

func lifecycleRegistration(now time.Time) contract.BrokerSessionRegistration {
	created := now.UnixMilli()
	return contract.BrokerSessionRegistration{
		RuntimeUID: 22001,
		Session: contract.UseSession{
			ID: "session-lifecycle", BindingID: "binding-lifecycle", ItemID: "item-lifecycle",
			ItemVersion: 1, PolicyEpoch: 1, BindingRevision: 1,
			PrincipalID: "agent-lifecycle", RuntimeIdentity: "uid:22001",
			AgentID: "agent-lifecycle", ProjectID: "project-lifecycle",
			Consumer: "easy-request", Purpose: "lifecycle log test",
			CreatedAt: created, LastUsedAt: created,
			IdleExpiresAt: created + 60_000, ExpiresAt: created + 120_000,
		},
		Binding: contract.UseBinding{
			ID: "binding-lifecycle", ItemID: "item-lifecycle", CreatedItemVersion: 1,
			PolicyEpoch: 1, Revision: 1, PrincipalType: "agent", PrincipalID: "agent-lifecycle",
			ProjectID: "project-lifecycle", Consumer: "easy-request", Purpose: "lifecycle log test",
			Policy: contract.HTTPPolicy{
				Protocol: "http", Transport: "structured", Scheme: "https", Host: "api.example.com", Port: 443,
				Methods: []string{"GET"}, PathPrefixes: []string{"/v1/"},
				Injection: contract.HTTPInjection{Type: "bearer"}, MaxRequestBytes: 1024,
				MaxResponseBytes: 4096, ResponseMode: "full",
			},
			Limits: contract.UseLimits{
				MaxRequests: 10, RequestsPerMinute: 10, MaxConcurrentRequests: 1,
			},
			IdleTimeoutMs: 60_000, AbsoluteTimeoutMs: 120_000, CreatedAt: created,
		},
	}
}

// steppedClock advances only when the test says so, which makes the recorded
// session duration exact rather than approximate.
type steppedClock struct {
	mu sync.Mutex
	at time.Time
}

func (clock *steppedClock) now() time.Time {
	clock.mu.Lock()
	defer clock.mu.Unlock()
	return clock.at
}

func (clock *steppedClock) advance(step time.Duration) {
	clock.mu.Lock()
	defer clock.mu.Unlock()
	clock.at = clock.at.Add(step)
}

// syncBuffer stands in for the daemon's stderr. The broker writes to it from
// its connection goroutines, so it has to be safe to share.
type syncBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (sink *syncBuffer) Write(value []byte) (int, error) {
	sink.mu.Lock()
	defer sink.mu.Unlock()
	return sink.buffer.Write(value)
}

func (sink *syncBuffer) Bytes() []byte {
	sink.mu.Lock()
	defer sink.mu.Unlock()
	return append([]byte(nil), sink.buffer.Bytes()...)
}

func (sink *syncBuffer) String() string {
	return string(sink.Bytes())
}

func (sink *syncBuffer) lines() []string {
	text := strings.TrimSuffix(sink.String(), "\n")
	if text == "" {
		return nil
	}
	return strings.Split(text, "\n")
}
