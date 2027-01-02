package session

import (
	"errors"
	"io"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/1p-dev/1p/services/vault/internal/contract"
	"github.com/1p-dev/1p/services/vault/internal/opaque"
)

var (
	ErrInvalidCapability = errors.New("vault use session is invalid or revoked")
	ErrPeerMismatch      = ErrInvalidCapability
	ErrExpired           = errors.New("vault use session has expired")
	ErrLimitExceeded     = errors.New("vault use session limit has been reached")
	ErrDuplicate         = errors.New("vault use session is already registered")
	ErrInvalidSelector   = errors.New("vault use revocation selector is invalid")
	ErrStaleGrant        = errors.New("gateway authorisation metadata is stale")
)

var (
	ErrInvalidSession   = ErrInvalidCapability
	ErrConcurrencyLimit = ErrLimitExceeded
	ErrRequestLimit     = ErrLimitExceeded
	ErrRateLimit        = ErrLimitExceeded
)

type Options struct {
	Now func() time.Time
	// Log receives one lifecycle record per session at open and one at close.
	// The daemon passes its stderr, which systemd captures into the journal.
	// A nil writer disables the records entirely and queues nothing.
	Log io.Writer
}

type entry struct {
	hash              [32]byte
	registration      contract.BrokerSessionRegistration
	openedAtMs        int64
	requests          uint64
	active            uint32
	windowStartedAtMs int64
	windowRequests    uint64
	revoked           bool
}

const maxExpiredRecords = 512

type Store struct {
	mu           sync.Mutex
	now          func() time.Time
	byHash       map[[32]byte]*entry
	byID         map[string]*entry
	expired      map[[32]byte]uint32
	expiredOrder [][32]byte

	// Lifecycle records are queued under pendingMu while the store lock is
	// held and written under writeMu once it is not. The two locks are
	// deliberately separate from mu: the sink is the process's stderr, a
	// journald that is busy can make a write to it block, and a blocked write
	// must never hold the lock that every vault session operation needs.
	log       io.Writer
	pendingMu sync.Mutex
	pending   []LifecycleEvent
	writeMu   sync.Mutex
}

func NewStore(options Options) *Store {
	now := options.Now
	if now == nil {
		now = time.Now
	}
	return &Store{
		now: now, log: options.Log,
		byHash: make(map[[32]byte]*entry), byID: make(map[string]*entry),
		expired: make(map[[32]byte]uint32),
	}
}

func (store *Store) RegisterBroker(registration contract.BrokerSessionRegistration, capability *opaque.Bytes) error {
	if capability == nil || capability.Len() < 16 || capability.Len() > 1024 {
		return ErrInvalidCapability
	}
	if err := registration.Validate(store.now()); err != nil {
		return err
	}
	hash, err := capability.SHA256()
	if err != nil {
		return ErrInvalidCapability
	}

	nowMs := store.now().UnixMilli()

	// flushLifecycle is deferred before the unlock so that it runs after it.
	store.mu.Lock()
	defer store.flushLifecycle()
	defer store.mu.Unlock()
	store.pruneExpiredLocked(nowMs)
	if _, found := store.byHash[hash]; found {
		return ErrDuplicate
	}
	if _, found := store.byID[registration.Session.ID]; found {
		return ErrDuplicate
	}
	item := &entry{
		hash:         hash,
		registration: contract.CloneBrokerRegistration(registration),
		openedAtMs:   nowMs,
	}
	if _, wasExpired := store.expired[hash]; wasExpired {
		delete(store.expired, hash)
		store.expiredOrder = slices.DeleteFunc(store.expiredOrder, func(existing [32]byte) bool { return existing == hash })
	}
	store.byHash[hash] = item
	store.byID[registration.Session.ID] = item
	store.recordLocked(lifecycleEvent(item, eventOpen, "", 0))
	return nil
}

type Lease struct {
	store        *Store
	item         *entry
	registration contract.BrokerSessionRegistration
	released     atomic.Bool
}

func (store *Store) AcquireOpaque(capability *opaque.Bytes, runtimeUID uint32) (*Lease, error) {
	if capability == nil || runtimeUID == 0 {
		return nil, ErrInvalidCapability
	}
	hash, err := capability.SHA256()
	if err != nil {
		return nil, ErrInvalidCapability
	}
	nowMs := store.now().UnixMilli()

	store.mu.Lock()
	defer store.flushLifecycle()
	defer store.mu.Unlock()
	item := store.byHash[hash]
	if item == nil {
		if expiredUID, expired := store.expired[hash]; expired && expiredUID == runtimeUID {
			return nil, ErrExpired
		}
		return nil, ErrInvalidCapability
	}
	if item.revoked {
		return nil, ErrInvalidCapability
	}
	if item.registration.RuntimeUID != runtimeUID {
		return nil, ErrPeerMismatch
	}
	if store.expiredLocked(item, nowMs) {
		store.removeLocked(item, OutcomeExpired, nowMs)
		return nil, ErrExpired
	}
	limits := item.registration.Binding.Limits
	if item.active >= limits.MaxConcurrentRequests {
		return nil, ErrLimitExceeded
	}
	if limits.MaxRequests > 0 && item.requests >= limits.MaxRequests {
		return nil, ErrLimitExceeded
	}
	if nowMs-item.windowStartedAtMs >= time.Minute.Milliseconds() || item.windowStartedAtMs == 0 {
		item.windowStartedAtMs = nowMs
		item.windowRequests = 0
	}
	if limits.RequestsPerMinute > 0 && item.windowRequests >= limits.RequestsPerMinute {
		return nil, ErrLimitExceeded
	}

	item.active++
	item.requests++
	item.windowRequests++
	item.registration.Session.LastUsedAt = nowMs
	idleExpiry := nowMs + item.registration.Binding.IdleTimeoutMs
	if idleExpiry > item.registration.Session.ExpiresAt {
		idleExpiry = item.registration.Session.ExpiresAt
	}
	if item.registration.Binding.ExpiresAt != nil && idleExpiry > *item.registration.Binding.ExpiresAt {
		idleExpiry = *item.registration.Binding.ExpiresAt
	}
	item.registration.Session.IdleExpiresAt = idleExpiry
	return &Lease{
		store:        store,
		item:         item,
		registration: contract.CloneBrokerRegistration(item.registration),
	}, nil
}

// ValidateOpaque checks the UID-bound capability without consuming a request
// allowance. The compatibility listener uses it only while being created.
func (store *Store) ValidateOpaque(capability *opaque.Bytes, runtimeUID uint32) (contract.BrokerSessionRegistration, error) {
	if capability == nil || runtimeUID == 0 {
		return contract.BrokerSessionRegistration{}, ErrInvalidCapability
	}
	hash, err := capability.SHA256()
	if err != nil {
		return contract.BrokerSessionRegistration{}, ErrInvalidCapability
	}
	store.mu.Lock()
	defer store.mu.Unlock()
	item := store.byHash[hash]
	if item == nil || item.revoked || item.registration.RuntimeUID != runtimeUID || store.expiredLocked(item, store.now().UnixMilli()) {
		return contract.BrokerSessionRegistration{}, ErrInvalidCapability
	}
	return contract.CloneBrokerRegistration(item.registration), nil
}

// ReleaseOpaque revokes the session selected by an opaque capability and the
// kernel-authenticated runtime UID. All mismatches deliberately look alike.
func (store *Store) ReleaseOpaque(capability *opaque.Bytes, runtimeUID uint32, sessionID string) error {
	if capability == nil || runtimeUID == 0 || sessionID == "" {
		return ErrInvalidCapability
	}
	hash, err := capability.SHA256()
	if err != nil {
		return ErrInvalidCapability
	}
	nowMs := store.now().UnixMilli()

	store.mu.Lock()
	defer store.flushLifecycle()
	defer store.mu.Unlock()
	item := store.byHash[hash]
	if item == nil || item.revoked || item.registration.RuntimeUID != runtimeUID ||
		item.registration.Session.ID != sessionID {
		return ErrInvalidCapability
	}
	if store.expiredLocked(item, nowMs) {
		store.removeLocked(item, OutcomeExpired, nowMs)
		return ErrInvalidCapability
	}
	store.removeLocked(item, OutcomeReleased, nowMs)
	return nil
}

func (lease *Lease) BrokerRegistration() (contract.BrokerSessionRegistration, bool) {
	if lease == nil || lease.store == nil || lease.item == nil {
		return contract.BrokerSessionRegistration{}, false
	}
	return contract.CloneBrokerRegistration(lease.registration), true
}

func (lease *Lease) ValidateGrant(grant contract.AuthorizationGrant) error {
	if lease == nil || grant.SessionID != lease.registration.Session.ID ||
		grant.ItemVersion != lease.registration.Session.ItemVersion ||
		grant.PolicyEpoch != lease.registration.Session.PolicyEpoch ||
		grant.BindingRevision != lease.registration.Session.BindingRevision {
		return ErrStaleGrant
	}
	return nil
}

func (lease *Lease) StillValid() bool {
	if lease == nil || lease.store == nil || lease.item == nil || lease.released.Load() {
		return false
	}
	lease.store.mu.Lock()
	defer lease.store.mu.Unlock()
	current := lease.store.byID[lease.item.registration.Session.ID]
	return current == lease.item && !current.revoked && !lease.store.expiredLocked(current, lease.store.now().UnixMilli())
}

func (lease *Lease) Release() {
	if lease == nil || lease.store == nil || lease.item == nil || !lease.released.CompareAndSwap(false, true) {
		return
	}
	lease.store.mu.Lock()
	defer lease.store.mu.Unlock()
	if lease.item.active > 0 {
		lease.item.active--
	}
}

func (store *Store) Revoke(request contract.RevokeRequest) (int, error) {
	if request.ID == "" || (request.Scope != contract.RevokeSession && request.Scope != contract.RevokeBinding && request.Scope != contract.RevokeItem) {
		return 0, ErrInvalidSelector
	}
	nowMs := store.now().UnixMilli()

	store.mu.Lock()
	defer store.flushLifecycle()
	defer store.mu.Unlock()
	removed := 0
	for _, item := range store.byID {
		matches := request.Scope == contract.RevokeSession && item.registration.Session.ID == request.ID
		matches = matches || request.Scope == contract.RevokeBinding && item.registration.Session.BindingID == request.ID
		matches = matches || request.Scope == contract.RevokeItem && item.registration.Session.ItemID == request.ID
		if !matches {
			continue
		}
		store.removeLocked(item, OutcomeRevoked, nowMs)
		removed++
	}
	return removed, nil
}

// RevokeAll tears down every session because the broker lost the gateway
// control connection and can no longer authorise any of them. No session was
// released and none was revoked by name, so each one closes as dropped, which
// a census reads apart from an operator's revoke.
func (store *Store) RevokeAll() int {
	nowMs := store.now().UnixMilli()

	store.mu.Lock()
	defer store.flushLifecycle()
	defer store.mu.Unlock()
	removed := len(store.byID)
	for _, item := range store.byID {
		store.removeLocked(item, OutcomeDropped, nowMs)
	}
	clear(store.expired)
	clear(store.expiredOrder)
	store.expiredOrder = store.expiredOrder[:0]
	return removed
}

func (store *Store) Count() int {
	nowMs := store.now().UnixMilli()

	store.mu.Lock()
	defer store.flushLifecycle()
	defer store.mu.Unlock()
	store.pruneExpiredLocked(nowMs)
	return len(store.byID)
}

func (store *Store) expiredLocked(item *entry, nowMs int64) bool {
	if item.registration.Session.ExpiresAt <= nowMs || item.registration.Session.IdleExpiresAt <= nowMs {
		return true
	}
	return item.registration.Binding.ExpiresAt != nil && *item.registration.Binding.ExpiresAt <= nowMs
}

func (store *Store) pruneExpiredLocked(nowMs int64) {
	for _, item := range store.byID {
		if store.expiredLocked(item, nowMs) {
			store.removeLocked(item, OutcomeExpired, nowMs)
		}
	}
}

// removeLocked is the one place a session leaves the store, so it is also the
// one place a close record is written. Every teardown reaches it.
func (store *Store) removeLocked(item *entry, outcome Outcome, nowMs int64) {
	item.revoked = true
	delete(store.byHash, item.hash)
	delete(store.byID, item.registration.Session.ID)
	if outcome == OutcomeExpired {
		store.recordExpiredLocked(item.hash, item.registration.RuntimeUID)
	}
	store.recordLocked(lifecycleEvent(item, eventClose, outcome, nowMs-item.openedAtMs))
}

func (store *Store) recordExpiredLocked(hash [32]byte, runtimeUID uint32) {
	if _, exists := store.expired[hash]; exists {
		store.expired[hash] = runtimeUID
		return
	}
	if len(store.expiredOrder) >= maxExpiredRecords {
		delete(store.expired, store.expiredOrder[0])
		copy(store.expiredOrder, store.expiredOrder[1:])
		store.expiredOrder[len(store.expiredOrder)-1] = hash
	} else {
		store.expiredOrder = append(store.expiredOrder, hash)
	}
	store.expired[hash] = runtimeUID
}

func lifecycleEvent(item *entry, event string, outcome Outcome, durationMs int64) LifecycleEvent {
	session := item.registration.Session
	return LifecycleEvent{
		Event: event, SessionID: session.ID, AgentID: session.AgentID,
		ProjectID: session.ProjectID, ItemID: session.ItemID, BindingID: session.BindingID,
		RuntimeUID: item.registration.RuntimeUID, Outcome: outcome, DurationMs: durationMs,
	}
}

// recordLocked queues one record. It is called with the store lock held, so it
// must never do I/O: flushLifecycle writes the queue once that lock is gone.
func (store *Store) recordLocked(event LifecycleEvent) {
	if store.log == nil {
		return
	}
	store.pendingMu.Lock()
	store.pending = append(store.pending, event)
	store.pendingMu.Unlock()
}

// flushLifecycle writes every queued record. Callers defer it before they defer
// the unlock, so it runs after the store lock is released.
func (store *Store) flushLifecycle() {
	if store.log == nil {
		return
	}
	store.pendingMu.Lock()
	events := store.pending
	store.pending = nil
	store.pendingMu.Unlock()
	if len(events) == 0 {
		return
	}
	store.writeMu.Lock()
	defer store.writeMu.Unlock()
	for _, event := range events {
		_, _ = io.WriteString(store.log, event.String()+"\n")
	}
}
