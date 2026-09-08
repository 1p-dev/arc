package session

import (
	"strconv"
	"strings"
)

// LogPrefix opens every session lifecycle record. A host census selects the
// broker's session history with one grep for this word, so it never changes.
const LogPrefix = "vault-session"

const (
	eventOpen  = "open"
	eventClose = "close"
)

// Outcome names how a vault use session ended. These four words are the whole
// vocabulary a close record may carry.
type Outcome string

const (
	// OutcomeReleased: the runtime process that held the session released it.
	OutcomeReleased Outcome = "released"
	// OutcomeExpired: the session passed its idle or its absolute expiry.
	OutcomeExpired Outcome = "expired"
	// OutcomeRevoked: the gateway revoked the session, its binding or its item.
	OutcomeRevoked Outcome = "revoked"
	// OutcomeDropped: the broker lost the gateway control connection, so it
	// could no longer authorise any session and tore every one of them down.
	// The session ended on nobody's request and served no release. A clean
	// gateway restart reads this way too, which is the point: a census can
	// tell an operator's revoke from a gateway that went away.
	OutcomeDropped Outcome = "dropped"
)

// LifecycleEvent is one session lifecycle record.
//
// It carries identifiers and timings only. It never carries secret material,
// the length of any secret, an item title or any other name: a journal is read
// by whoever can read the host, and the broker's whole purpose is that reading
// the host is not the same as reading the secrets.
type LifecycleEvent struct {
	Event      string
	SessionID  string
	AgentID    string
	ProjectID  string
	ItemID     string
	BindingID  string
	RuntimeUID uint32
	Outcome    Outcome
	DurationMs int64
}

// String renders the event as one key=value record on one line.
func (event LifecycleEvent) String() string {
	var record strings.Builder
	record.WriteString(LogPrefix)
	appendField(&record, "event", event.Event)
	appendField(&record, "session", event.SessionID)
	if event.AgentID != "" {
		appendField(&record, "agent", event.AgentID)
	}
	if event.ProjectID != "" {
		appendField(&record, "project", event.ProjectID)
	}
	appendField(&record, "item", event.ItemID)
	appendField(&record, "binding", event.BindingID)
	appendField(&record, "uid", strconv.FormatUint(uint64(event.RuntimeUID), 10))
	if event.Event == eventClose {
		appendField(&record, "outcome", string(event.Outcome))
		appendField(&record, "duration_ms", strconv.FormatInt(event.DurationMs, 10))
	}
	return record.String()
}

func appendField(record *strings.Builder, key, value string) {
	record.WriteByte(' ')
	record.WriteString(key)
	record.WriteByte('=')
	record.WriteString(quoteUnlessPlain(value))
}

// quoteUnlessPlain leaves an ordinary identifier bare and quotes anything that
// would break the one-line, one-record shape.
//
// Identifiers reach the broker from the gateway, and the registration contract
// checks agentId and projectId for nothing at all, so an unquoted value holding
// a newline could forge a second record in the journal. Quoting is the defence,
// not decoration.
func quoteUnlessPlain(value string) string {
	if value == "" {
		return `""`
	}
	for index := 0; index < len(value); index++ {
		character := value[index]
		if character <= ' ' || character >= 0x7f ||
			character == '"' || character == '=' || character == '\\' {
			return strconv.Quote(value)
		}
	}
	return value
}
