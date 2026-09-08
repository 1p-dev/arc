package session

import (
	"bytes"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
)

// TestCloseRecordNamesEveryOutcome walks each of the four ways a session ends
// and pins the word the close record carries for it. The vocabulary is what an
// operator greps to tell a clean release from a session the broker dropped.
func TestCloseRecordNamesEveryOutcome(t *testing.T) {
	for _, testCase := range []struct {
		name string
		end  func(store *Store, capability *opaque.Bytes)
		want Outcome
	}{
		{
			name: "released by the runtime process",
			end: func(store *Store, capability *opaque.Bytes) {
				_ = store.ReleaseOpaque(capability, 22001, "session-outcome")
			},
			want: OutcomeReleased,
		},
		{
			name: "revoked by the gateway",
			end: func(store *Store, _ *opaque.Bytes) {
				_, _ = store.Revoke(contract.RevokeRequest{Scope: contract.RevokeSession, ID: "session-outcome"})
			},
			want: OutcomeRevoked,
		},
		{
			name: "dropped with the gateway control connection",
			end: func(store *Store, _ *opaque.Bytes) {
				store.RevokeAll()
			},
			want: OutcomeDropped,
		},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			clock := &steppedClock{at: time.UnixMilli(1_757_000_000_000).UTC()}
			log := &syncBuffer{}
			store := NewStore(Options{Now: clock.now, Log: log})
			capability := opaque.New([]byte("opaque-outcome-capability"))
			defer capability.Destroy()
			if err := store.RegisterBroker(outcomeRegistration(clock.at), capability); err != nil {
				t.Fatalf("register: %v", err)
			}
			clock.advance(2 * time.Second)

			testCase.end(store, capability)

			assertClose(t, log, string(testCase.want), 2000)
		})
	}

	t.Run("expired on its own", func(t *testing.T) {
		clock := &steppedClock{at: time.UnixMilli(1_757_000_000_000).UTC()}
		log := &syncBuffer{}
		store := NewStore(Options{Now: clock.now, Log: log})
		capability := opaque.New([]byte("opaque-outcome-capability"))
		defer capability.Destroy()
		if err := store.RegisterBroker(outcomeRegistration(clock.at), capability); err != nil {
			t.Fatalf("register: %v", err)
		}
		// Past the session's idle expiry, so the next sweep prunes it.
		clock.advance(61 * time.Second)
		if store.Count() != 0 {
			t.Fatal("expired session was not pruned")
		}

		assertClose(t, log, string(OutcomeExpired), 61_000)
	})
}

// TestLifecycleRecordCannotForgeASecondRecord pins the quoting. agentId and
// projectId reach the broker from the gateway and the registration contract
// checks neither for control characters, so an unquoted value holding a newline
// would write a second, fabricated record into the journal.
func TestLifecycleRecordCannotForgeASecondRecord(t *testing.T) {
	record := LifecycleEvent{
		Event:      "open",
		SessionID:  "session-forge",
		AgentID:    "agent\nvault-session event=close session=someone-else outcome=released",
		ProjectID:  "a project with spaces",
		ItemID:     "item-forge",
		BindingID:  "binding-forge",
		RuntimeUID: 22001,
	}.String()

	// The forged text survives inside the value, escaped. What it cannot do is
	// start a line, and only a line start makes a record, so it stays inert.
	if strings.ContainsAny(record, "\r\n") {
		t.Fatalf("a lifecycle record spans more than one line: %q", record)
	}
	if !strings.HasPrefix(record, LogPrefix+" ") {
		t.Fatalf("a lifecycle record does not open with its prefix: %q", record)
	}
	const wantAgent = `agent="agent\nvault-session event=close session=someone-else outcome=released"`
	if !strings.Contains(record, wantAgent) {
		t.Fatalf("the hostile agent id was not quoted:\n got %s\nwant a field %s", record, wantAgent)
	}
	if !strings.Contains(record, `project="a project with spaces"`) {
		t.Fatalf("a value with spaces was not quoted: %s", record)
	}
}

func assertClose(t *testing.T, log *syncBuffer, outcome string, durationMs int64) {
	t.Helper()
	lines := log.lines()
	if len(lines) != 2 {
		t.Fatalf("expected an open and a close record, got %d:\n%s", len(lines), log.String())
	}
	want := "vault-session event=close session=session-outcome agent=agent-outcome " +
		"project=project-outcome item=item-outcome binding=binding-outcome uid=22001 " +
		"outcome=" + outcome + " duration_ms=" + strconv.FormatInt(durationMs, 10)
	if lines[1] != want {
		t.Fatalf("close record:\n got %q\nwant %q", lines[1], want)
	}
}

func outcomeRegistration(now time.Time) contract.BrokerSessionRegistration {
	created := now.UnixMilli()
	return contract.BrokerSessionRegistration{
		RuntimeUID: 22001,
		Session: contract.UseSession{
			ID: "session-outcome", BindingID: "binding-outcome", ItemID: "item-outcome",
			ItemVersion: 1, PolicyEpoch: 1, BindingRevision: 1,
			PrincipalID: "agent-outcome", RuntimeIdentity: "uid:22001",
			AgentID: "agent-outcome", ProjectID: "project-outcome",
			Consumer: "easy-request", Purpose: "outcome vocabulary test",
			CreatedAt: created, LastUsedAt: created,
			IdleExpiresAt: created + 60_000, ExpiresAt: created + 120_000,
		},
		Binding: contract.UseBinding{
			ID: "binding-outcome", ItemID: "item-outcome", CreatedItemVersion: 1,
			PolicyEpoch: 1, Revision: 1, PrincipalType: "agent", PrincipalID: "agent-outcome",
			ProjectID: "project-outcome", Consumer: "easy-request", Purpose: "outcome vocabulary test",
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

type syncBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (sink *syncBuffer) Write(value []byte) (int, error) {
	sink.mu.Lock()
	defer sink.mu.Unlock()
	return sink.buffer.Write(value)
}

func (sink *syncBuffer) String() string {
	sink.mu.Lock()
	defer sink.mu.Unlock()
	return sink.buffer.String()
}

func (sink *syncBuffer) lines() []string {
	text := strings.TrimSuffix(sink.String(), "\n")
	if text == "" {
		return nil
	}
	return strings.Split(text, "\n")
}
