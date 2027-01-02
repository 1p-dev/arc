package broker

import (
	"context"
	"errors"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"github.com/1p-dev/1p/services/vault/internal/contract"
	"github.com/1p-dev/1p/services/vault/internal/opaque"
	"github.com/1p-dev/1p/services/vault/internal/peer"
	"github.com/1p-dev/1p/services/vault/internal/protocol"
	"github.com/1p-dev/1p/services/vault/internal/session"
	"github.com/1p-dev/1p/services/vault/internal/wire"
)

var (
	errNoControl          = errors.New("gateway control connection is unavailable")
	errControlReplaced    = errors.New("a gateway control connection is already active")
	errAuthorisation      = errors.New("gateway authorisation failed")
	errSessionExpired     = errors.New("vault use session has expired")
	errStaleAuthorisation = errors.New("gateway authorisation metadata is stale")
	// The gateway never answered, which is not a refusal: the same command can work a moment later.
	errAuthorisationTimeout = errors.New("the gateway did not answer the authorisation request in time")
)

type authorizationReply struct {
	result wire.AuthorizationResult
	secret *opaque.Bytes
	err    error
}

type controlHub struct {
	mu      sync.Mutex
	current *controlConnection
}

func (h *controlHub) attach(connection *controlConnection) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.current != nil && h.current != connection {
		return errControlReplaced
	}
	h.current = connection
	return nil
}

func (h *controlHub) detach(connection *controlConnection) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.current != connection {
		return false
	}
	h.current = nil
	return true
}

func (h *controlHub) authorize(
	ctx context.Context,
	lease *session.Lease,
	capability *opaque.Bytes,
) (*opaque.Bytes, error) {
	h.mu.Lock()
	connection := h.current
	h.mu.Unlock()
	if connection == nil {
		return nil, errNoControl
	}
	return connection.authorize(ctx, lease, capability)
}

type controlConnection struct {
	server    *Server
	conn      net.Conn
	writeMu   sync.Mutex
	pendingMu sync.Mutex
	pending   map[uint64]chan authorizationReply
	nextID    atomic.Uint64
	active    bool
}

func (s *Server) handleControl(ctx context.Context, connection net.Conn) {
	identity, err := s.config.PeerSource(connection)
	if err != nil || peer.ValidateControl(identity, s.config.ControlUIDs) != nil {
		return
	}
	_ = connection.SetReadDeadline(time.Now().Add(controlHandshakeTimeout))
	control := &controlConnection{
		server:  s,
		conn:    connection,
		pending: make(map[uint64]chan authorizationReply),
	}
	defer control.close()
	for ctx.Err() == nil {
		frame, err := protocol.ReadFrame(connection, s.config.ProtocolLimits)
		if err != nil {
			return
		}
		if !control.handleFrame(frame) {
			return
		}
		if control.active {
			_ = connection.SetReadDeadline(time.Time{})
		}
	}
}

func (c *controlConnection) handleFrame(frame protocol.Frame) bool {
	defer frame.Clear()
	switch frame.Kind {
	case protocol.KindHealthRequest:
		var request wire.HealthRequest
		if protocol.DecodeJSON(frame, &request) != nil {
			c.writeError(frame.StreamID, "protocol_invalid", "the health request is invalid")
			return false
		}
		response := wire.HealthResponse{
			Status: "ok", ProtocolVersion: protocol.Version, StartedAt: c.server.startedAt,
		}
		return c.writeJSON(protocol.KindHealthResponse, frame.StreamID, response) == nil
	case protocol.KindControlHello:
		var hello wire.ControlHello
		if protocol.DecodeJSON(frame, &hello) != nil || hello.Role != "gateway" || hello.ProtocolVersion != protocol.Version {
			c.writeError(frame.StreamID, "protocol_invalid", "the control hello is invalid")
			return false
		}
		if c.active || c.server.controls.attach(c) != nil {
			c.writeError(frame.StreamID, "control_unavailable", "a gateway control connection is already active")
			return false
		}
		c.active = true
		return c.writeJSON(protocol.KindAck, frame.StreamID, wire.Acknowledgement{OK: true}) == nil
	case protocol.KindRegisterSession:
		if !c.active {
			c.writeError(frame.StreamID, "control_required", "the gateway control hello is required")
			return false
		}
		var registration contract.BrokerSessionRegistration
		if protocol.DecodeJSON(frame, &registration) != nil {
			c.writeError(frame.StreamID, "registration_invalid", "the vault use session registration is invalid")
			return false
		}
		capability, err := c.readOpaque(protocol.KindCapability, frame.StreamID)
		if err != nil {
			c.writeError(frame.StreamID, "protocol_invalid", "the session capability frame is invalid")
			return false
		}
		defer capability.Destroy()
		if err := c.server.sessions.RegisterBroker(registration, capability); err != nil {
			c.writeError(frame.StreamID, "registration_denied", "the vault use session registration was denied")
			return true
		}
		return c.writeJSON(protocol.KindAck, frame.StreamID, wire.Acknowledgement{OK: true}) == nil
	case protocol.KindRevokeSession:
		if !c.active {
			c.writeError(frame.StreamID, "control_required", "the gateway control hello is required")
			return false
		}
		var request wire.RevokeSessionRequest
		if protocol.DecodeJSON(frame, &request) != nil {
			c.writeError(frame.StreamID, "revocation_invalid", "the vault use revocation request is invalid")
			return false
		}
		affected, err := c.server.sessions.Revoke(request)
		if err != nil {
			c.writeError(frame.StreamID, "revocation_invalid", "the vault use revocation request is invalid")
			return true
		}
		if request.Scope == contract.RevokeSession {
			c.server.closeProxies(request.ID)
		} else {
			c.server.closeAllProxies()
		}
		return c.writeJSON(protocol.KindAck, frame.StreamID, wire.Acknowledgement{OK: true, Affected: affected}) == nil
	case protocol.KindAuthorizeResult:
		if !c.active {
			return false
		}
		return c.handleAuthorizationResult(frame)
	default:
		c.writeError(frame.StreamID, "protocol_invalid", "the control frame kind is not allowed")
		return false
	}
}

func (c *controlConnection) handleAuthorizationResult(frame protocol.Frame) bool {
	var result wire.AuthorizationResult
	if protocol.DecodeJSON(frame, &result) != nil {
		c.deliver(frame.StreamID, authorizationReply{err: errAuthorisation})
		return false
	}
	var secret *opaque.Bytes
	if result.Allowed {
		value, err := c.readOpaque(protocol.KindSecret, frame.StreamID)
		if err != nil {
			c.deliver(frame.StreamID, authorizationReply{err: errAuthorisation})
			return false
		}
		secret = value
	}
	if !c.deliver(frame.StreamID, authorizationReply{result: result, secret: secret}) && secret != nil {
		secret.Destroy()
	}
	return true
}

func (c *controlConnection) authorize(
	ctx context.Context,
	lease *session.Lease,
	capability *opaque.Bytes,
) (*opaque.Bytes, error) {
	registration, ok := lease.BrokerRegistration()
	if !ok {
		return nil, errAuthorisation
	}
	request := wire.AuthorizationRequest{
		SessionID: registration.Session.ID, BindingID: registration.Session.BindingID,
		ItemID: registration.Session.ItemID, ItemVersion: registration.Session.ItemVersion,
		PolicyEpoch: registration.Session.PolicyEpoch, BindingRevision: registration.Session.BindingRevision,
		PrincipalID: registration.Session.PrincipalID, RuntimeIdentity: registration.Session.RuntimeIdentity,
		ProjectID: registration.Session.ProjectID, Consumer: registration.Session.Consumer,
		Purpose: registration.Session.Purpose,
	}
	streamID := uint64(1)<<63 | c.nextID.Add(1)
	replies := make(chan authorizationReply, 1)
	c.pendingMu.Lock()
	c.pending[streamID] = replies
	c.pendingMu.Unlock()
	if err := c.writeAuthorization(streamID, request, capability); err != nil {
		c.removePending(streamID)
		return nil, errNoControl
	}
	select {
	case <-ctx.Done():
		c.cancelPending(streamID, replies)
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, errAuthorisationTimeout
		}
		return nil, errAuthorisation
	case reply := <-replies:
		if reply.err != nil {
			return nil, reply.err
		}
		if !reply.result.Allowed || reply.secret == nil {
			if !reply.result.Allowed && reply.result.DenialCode == "session_expired" {
				return nil, errSessionExpired
			}
			return nil, errAuthorisation
		}
		if lease.ValidateGrant(contract.AuthorizationGrant{
			SessionID:       reply.result.SessionID,
			ItemVersion:     reply.result.ItemVersion,
			PolicyEpoch:     reply.result.PolicyEpoch,
			BindingRevision: reply.result.BindingRevision,
		}) != nil {
			reply.secret.Destroy()
			return nil, errStaleAuthorisation
		}
		return reply.secret, nil
	}
}

func (c *controlConnection) writeAuthorization(streamID uint64, request wire.AuthorizationRequest, capability *opaque.Bytes) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if err := protocol.WriteJSON(c.conn, protocol.KindAuthorizeRequest, streamID, request, c.server.config.ProtocolLimits); err != nil {
		return err
	}
	return capability.Use(func(value []byte) error {
		return protocol.WriteFrame(c.conn, protocol.Frame{
			Kind: protocol.KindCapability, StreamID: streamID, Payload: value,
		}, c.server.config.ProtocolLimits)
	})
}

func (c *controlConnection) readOpaque(kind protocol.Kind, streamID uint64) (*opaque.Bytes, error) {
	frame, err := protocol.ReadFrame(c.conn, c.server.config.ProtocolLimits)
	if err != nil {
		return nil, err
	}
	if frame.Kind != kind || frame.StreamID != streamID {
		frame.Clear()
		return nil, errors.New("opaque frame does not match its metadata frame")
	}
	value := opaque.Take(frame.Payload)
	frame.Payload = nil
	return value, nil
}

func (c *controlConnection) deliver(streamID uint64, reply authorizationReply) bool {
	c.pendingMu.Lock()
	defer c.pendingMu.Unlock()
	destination := c.pending[streamID]
	if destination == nil {
		return false
	}
	delete(c.pending, streamID)
	destination <- reply
	return true
}

func (c *controlConnection) removePending(streamID uint64) {
	c.pendingMu.Lock()
	delete(c.pending, streamID)
	c.pendingMu.Unlock()
}

func (c *controlConnection) cancelPending(streamID uint64, replies <-chan authorizationReply) {
	c.removePending(streamID)
	select {
	case reply := <-replies:
		if reply.secret != nil {
			reply.secret.Destroy()
		}
	default:
	}
}

func (c *controlConnection) writeJSON(kind protocol.Kind, streamID uint64, value any) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return protocol.WriteJSON(c.conn, kind, streamID, value, c.server.config.ProtocolLimits)
}

func (c *controlConnection) writeError(streamID uint64, code, message string) {
	_ = c.writeJSON(protocol.KindError, streamID, wire.Error{Code: code, Message: message})
}

func (c *controlConnection) close() {
	if c.active && c.server.controls.detach(c) {
		c.server.sessions.RevokeAll()
		c.server.closeAllProxies()
	}
	c.pendingMu.Lock()
	for streamID, destination := range c.pending {
		delete(c.pending, streamID)
		destination <- authorizationReply{err: errNoControl}
	}
	c.pendingMu.Unlock()
}
