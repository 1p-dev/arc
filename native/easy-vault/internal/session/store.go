package session

import (
	"errors"
	"sync"
	"sync/atomic"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
)

var (
	ErrInvalidCapability = errors.New("vault use session is invalid or revoked")
	ErrPeerMismatch      = ErrInvalidCapability
	ErrExpired           = ErrInvalidCapability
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
}

type entry struct {
	hash              [32]byte
	registration      contract.BrokerSessionRegistration
	requests          uint64
	active            uint32
	windowStartedAtMs int64
	windowRequests    uint64
	revoked           bool
}

type Store struct {
	mu     sync.Mutex
	now    func() time.Time
	byHash map[[32]byte]*entry
	byID   map[string]*entry
}

func NewStore(options Options) *Store {
	now := options.Now
	if now == nil {
		now = time.Now
	}
	return &Store{now: now, byHash: make(map[[32]byte]*entry), byID: make(map[string]*entry)}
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

	store.mu.Lock()
	defer store.mu.Unlock()
	store.pruneExpiredLocked(store.now().UnixMilli())
	if _, found := store.byHash[hash]; found {
		return ErrDuplicate
	}
	if _, found := store.byID[registration.Session.ID]; found {
		return ErrDuplicate
	}
	item := &entry{hash: hash, registration: contract.CloneBrokerRegistration(registration)}
	store.byHash[hash] = item
	store.byID[registration.Session.ID] = item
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
	defer store.mu.Unlock()
	item := store.byHash[hash]
	if item == nil || item.revoked {
		return nil, ErrInvalidCapability
	}
	if item.registration.RuntimeUID != runtimeUID {
		return nil, ErrPeerMismatch
	}
	if store.expiredLocked(item, nowMs) {
		store.removeLocked(item)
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
	defer store.mu.Unlock()
	item := store.byHash[hash]
	if item == nil || item.revoked || item.registration.RuntimeUID != runtimeUID ||
		item.registration.Session.ID != sessionID {
		return ErrInvalidCapability
	}
	if store.expiredLocked(item, nowMs) {
		store.removeLocked(item)
		return ErrInvalidCapability
	}
	store.removeLocked(item)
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
	store.mu.Lock()
	defer store.mu.Unlock()
	removed := 0
	for _, item := range store.byID {
		matches := request.Scope == contract.RevokeSession && item.registration.Session.ID == request.ID
		matches = matches || request.Scope == contract.RevokeBinding && item.registration.Session.BindingID == request.ID
		matches = matches || request.Scope == contract.RevokeItem && item.registration.Session.ItemID == request.ID
		if !matches {
			continue
		}
		store.removeLocked(item)
		removed++
	}
	return removed, nil
}

func (store *Store) RevokeAll() int {
	store.mu.Lock()
	defer store.mu.Unlock()
	removed := len(store.byID)
	for _, item := range store.byID {
		item.revoked = true
	}
	clear(store.byHash)
	clear(store.byID)
	return removed
}

func (store *Store) Count() int {
	store.mu.Lock()
	defer store.mu.Unlock()
	store.pruneExpiredLocked(store.now().UnixMilli())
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
			store.removeLocked(item)
		}
	}
}

func (store *Store) removeLocked(item *entry) {
	item.revoked = true
	delete(store.byHash, item.hash)
	delete(store.byID, item.registration.Session.ID)
}
