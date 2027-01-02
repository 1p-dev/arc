package broker

import (
	"context"
	"errors"
	"net"
	"time"

	"github.com/1p-dev/1p/services/vault/internal/contract"
	"github.com/1p-dev/1p/services/vault/internal/httpbroker"
	"github.com/1p-dev/1p/services/vault/internal/opaque"
	"github.com/1p-dev/1p/services/vault/internal/peer"
	"github.com/1p-dev/1p/services/vault/internal/protocol"
	"github.com/1p-dev/1p/services/vault/internal/session"
	"github.com/1p-dev/1p/services/vault/internal/wire"
)

func (s *Server) handleData(ctx context.Context, connection net.Conn) {
	identity, err := s.config.PeerSource(connection)
	if err != nil || !identity.Verified || identity.UID == 0 {
		return
	}
	_ = connection.SetDeadline(time.Now().Add(s.config.AuthorizationTimeout + 130*time.Second))
	initialLimits := s.config.ProtocolLimits
	initialLimits.Capability = 1
	initialLimits.Secret = 1
	initialLimits.Body = 1
	frame, err := protocol.ReadFrame(connection, initialLimits)
	if err != nil {
		return
	}
	defer frame.Clear()
	switch frame.Kind {
	case protocol.KindReleaseSession:
		s.handleDataRelease(connection, identity, frame)
		return
	case protocol.KindStartProxy:
		s.handleDataStartProxy(connection, identity, frame)
		return
	case protocol.KindProxyReport:
		s.handleDataProxyReport(connection, identity, frame)
		return
	case protocol.KindSignSSH:
		s.handleDataSignSSH(ctx, connection, identity, frame)
		return
	case protocol.KindResolveSecret:
		s.handleDataResolveSecret(ctx, connection, identity, frame)
		return
	case protocol.KindExecuteHTTPRequest:
	default:
		s.writeDataError(connection, frame.StreamID, "protocol_invalid", "the data frame kind is not allowed")
		return
	}
	var message wire.ExecuteHTTPRequest
	if protocol.DecodeJSON(frame, &message) != nil {
		s.writeDataError(connection, frame.StreamID, "request_invalid", "the structured HTTP request is invalid")
		return
	}
	capability, err := s.readDataOpaque(connection, protocol.KindCapability, frame.StreamID, s.config.ProtocolLimits)
	if err != nil {
		s.writeDataError(connection, frame.StreamID, "protocol_invalid", "the session capability frame is invalid")
		return
	}
	defer capability.Destroy()
	lease, err := s.sessions.AcquireOpaque(capability, identity.UID)
	if err != nil {
		s.writeSessionError(connection, frame.StreamID, err)
		return
	}
	defer lease.Release()
	registration, ok := lease.BrokerRegistration()
	if !ok {
		s.writeDataError(connection, frame.StreamID, "session_invalid", "the vault use session is invalid or revoked")
		return
	}
	if peer.ValidateRuntime(identity, registration.RuntimeUID) != nil {
		s.writeDataError(connection, frame.StreamID, "session_denied", "the vault use session does not belong to this process")
		return
	}
	if int64(message.BodyBytes) > registration.Binding.Policy.MaxRequestBytes {
		s.writeDataError(connection, frame.StreamID, "request_too_large", "the HTTP request body exceeds its limit")
		return
	}
	body := []byte(nil)
	if message.BodyBytes > 0 {
		limits := s.config.ProtocolLimits
		limits.Body = message.BodyBytes
		bodyValue, err := s.readDataOpaque(connection, protocol.KindBody, frame.StreamID, limits)
		if err != nil || bodyValue.Len() != int(message.BodyBytes) {
			if bodyValue != nil {
				bodyValue.Destroy()
			}
			s.writeDataError(connection, frame.StreamID, "protocol_invalid", "the HTTP body frame is invalid")
			return
		}
		err = bodyValue.Use(func(value []byte) error {
			body = append([]byte(nil), value...)
			return nil
		})
		bodyValue.Destroy()
		if err != nil {
			return
		}
		defer clear(body)
	}
	request := httpbroker.Request{
		Method: message.Method, URL: message.URL, Headers: message.Headers,
		Body: body, TimeoutMs: message.TimeoutMs,
	}
	if err := httpbroker.ValidateRequest(registration.Binding.Policy, request, int64(message.BodyBytes)); err != nil {
		s.writeHTTPError(connection, frame.StreamID, err)
		return
	}
	authorizationContext, cancel := context.WithTimeout(ctx, s.config.AuthorizationTimeout)
	secret, err := s.controls.authorize(authorizationContext, lease, capability)
	cancel()
	if err != nil || secret == nil {
		s.writeAuthorisationError(connection, frame.StreamID, err)
		return
	}
	defer secret.Destroy()
	if !lease.StillValid() {
		s.writeDataError(connection, frame.StreamID, "session_stale", "the vault use session is no longer valid")
		return
	}
	response, err := s.config.Executor.Execute(ctx, registration.Binding, request, secret)
	if err != nil {
		s.writeHTTPError(connection, frame.StreamID, err)
		return
	}
	defer clear(response.Body)
	metadata := wire.HTTPResponse{
		StatusCode: response.StatusCode, Headers: response.Headers, BodyBytes: uint32(len(response.Body)),
	}
	if err := protocol.WriteJSON(connection, protocol.KindHTTPResponse, frame.StreamID, metadata, s.config.ProtocolLimits); err != nil {
		return
	}
	if len(response.Body) > 0 {
		_ = protocol.WriteFrame(connection, protocol.Frame{
			Kind: protocol.KindBody, StreamID: frame.StreamID, Payload: response.Body,
		}, s.config.ProtocolLimits)
	}
}

func (s *Server) handleDataResolveSecret(
	ctx context.Context,
	connection net.Conn,
	identity peer.Identity,
	frame protocol.Frame,
) {
	var request wire.ResolveSecretRequest
	if protocol.DecodeJSON(frame, &request) != nil || request.ItemID == "" || len(request.ItemID) > 200 {
		s.writeDataError(connection, frame.StreamID, "request_invalid", "the vault reference is invalid")
		return
	}
	capability, err := s.readDataOpaque(connection, protocol.KindCapability, frame.StreamID, s.config.ProtocolLimits)
	if err != nil {
		s.writeDataError(connection, frame.StreamID, "protocol_invalid", "the session capability frame is invalid")
		return
	}
	defer capability.Destroy()
	lease, err := s.sessions.AcquireOpaque(capability, identity.UID)
	if err != nil {
		s.writeSessionError(connection, frame.StreamID, err)
		return
	}
	defer lease.Release()
	registration, ok := lease.BrokerRegistration()
	if !ok || registration.Binding.Policy.Protocol != contract.CommandProtocol ||
		registration.Session.ItemID != request.ItemID ||
		peer.ValidateRuntime(identity, registration.RuntimeUID) != nil {
		s.writeDataError(connection, frame.StreamID, "session_denied", "the vault use session does not permit command replacement")
		return
	}
	authorizationContext, cancel := context.WithTimeout(ctx, s.config.AuthorizationTimeout)
	secret, err := s.controls.authorize(authorizationContext, lease, capability)
	cancel()
	if err != nil || secret == nil || !lease.StillValid() {
		if secret != nil {
			secret.Destroy()
		}
		s.writeAuthorisationError(connection, frame.StreamID, err)
		return
	}
	defer secret.Destroy()
	err = secret.Use(func(value []byte) error {
		return protocol.WriteFrame(connection, protocol.Frame{
			Kind: protocol.KindSecret, StreamID: frame.StreamID, Payload: value,
		}, s.config.ProtocolLimits)
	})
	if err != nil {
		return
	}
}

func (s *Server) handleDataRelease(connection net.Conn, identity peer.Identity, frame protocol.Frame) {
	var request wire.ReleaseSessionRequest
	if protocol.DecodeJSON(frame, &request) != nil || request.SessionID == "" {
		s.writeDataError(connection, frame.StreamID, "release_invalid", "the vault use release request is invalid")
		return
	}
	capability, err := s.readDataOpaque(connection, protocol.KindCapability, frame.StreamID, s.config.ProtocolLimits)
	if err != nil {
		s.writeDataError(connection, frame.StreamID, "protocol_invalid", "the session capability frame is invalid")
		return
	}
	defer capability.Destroy()
	if err := s.sessions.ReleaseOpaque(capability, identity.UID, request.SessionID); err != nil {
		s.writeDataError(connection, frame.StreamID, "session_invalid", "the vault use session is invalid or revoked")
		return
	}
	s.closeProxies(request.SessionID)
	_ = protocol.WriteJSON(connection, protocol.KindAck, frame.StreamID, wire.Acknowledgement{OK: true, Affected: 1}, s.config.ProtocolLimits)
}

func (s *Server) handleDataStartProxy(connection net.Conn, identity peer.Identity, frame protocol.Frame) {
	var request wire.StartProxyRequest
	if protocol.DecodeJSON(frame, &request) != nil {
		s.writeDataError(connection, frame.StreamID, "request_invalid", "the proxy request is invalid")
		return
	}
	capability, err := s.readDataOpaque(connection, protocol.KindCapability, frame.StreamID, s.config.ProtocolLimits)
	if err != nil {
		s.writeDataError(connection, frame.StreamID, "protocol_invalid", "the session capability frame is invalid")
		return
	}
	defer capability.Destroy()
	endpoint, err := s.startProxy(capability, identity.UID)
	if err != nil {
		s.writeDataError(connection, frame.StreamID, "session_denied", "the vault proxy session is invalid or revoked")
		return
	}
	if err := protocol.WriteJSON(connection, protocol.KindProxyEndpoint, frame.StreamID, endpoint, s.config.ProtocolLimits); err != nil {
		clear(endpoint.CACertPEM)
	}
}

// handleDataProxyReport returns the policy denials recorded by this session's
// compatibility proxies. It releases no secret and requires the same runtime
// identity as every other data operation, so the report stays visible only to
// the process that owns the session.
func (s *Server) handleDataProxyReport(connection net.Conn, identity peer.Identity, frame protocol.Frame) {
	var request wire.ProxyReportRequest
	if protocol.DecodeJSON(frame, &request) != nil {
		s.writeDataError(connection, frame.StreamID, "request_invalid", "the proxy report request is invalid")
		return
	}
	capability, err := s.readDataOpaque(connection, protocol.KindCapability, frame.StreamID, s.config.ProtocolLimits)
	if err != nil {
		s.writeDataError(connection, frame.StreamID, "protocol_invalid", "the session capability frame is invalid")
		return
	}
	defer capability.Destroy()
	lease, err := s.sessions.AcquireOpaque(capability, identity.UID)
	if err != nil {
		s.writeSessionError(connection, frame.StreamID, err)
		return
	}
	defer lease.Release()
	registration, ok := lease.BrokerRegistration()
	if !ok || peer.ValidateRuntime(identity, registration.RuntimeUID) != nil {
		s.writeDataError(connection, frame.StreamID, "session_denied", "the vault use session does not belong to this process")
		return
	}
	s.proxies.mu.Lock()
	proxies := append([]*httpbroker.CompatibilityProxy(nil), s.proxies.byID[registration.Session.ID]...)
	s.proxies.mu.Unlock()
	report := wire.ProxyReport{}
	for _, proxy := range proxies {
		for _, denial := range proxy.Denials() {
			report.Denied = append(report.Denied, wire.ProxyDenial{
				Method: denial.Method, Authority: denial.Authority, Path: denial.Path,
				Reason: denial.Reason, Count: denial.Count,
			})
		}
	}
	_ = protocol.WriteJSON(connection, protocol.KindProxyReportResult, frame.StreamID, report, s.config.ProtocolLimits)
}

func (s *Server) handleDataSignSSH(ctx context.Context, connection net.Conn, identity peer.Identity, frame protocol.Frame) {
	var request wire.SSHSignRequest
	if protocol.DecodeJSON(frame, &request) != nil || request.DataBytes == 0 || request.DataBytes > uint32(contract.MaxRequestBytes) {
		s.writeDataError(connection, frame.StreamID, "request_invalid", "the SSH signing request is invalid")
		return
	}
	capability, err := s.readDataOpaque(connection, protocol.KindCapability, frame.StreamID, s.config.ProtocolLimits)
	if err != nil {
		s.writeDataError(connection, frame.StreamID, "protocol_invalid", "the session capability frame is invalid")
		return
	}
	defer capability.Destroy()
	data, err := s.readDataOpaque(connection, protocol.KindBody, frame.StreamID, protocol.Limits{Body: request.DataBytes})
	if err != nil || data.Len() != int(request.DataBytes) {
		if data != nil {
			data.Destroy()
		}
		s.writeDataError(connection, frame.StreamID, "protocol_invalid", "the SSH signing payload is invalid")
		return
	}
	defer data.Destroy()
	lease, err := s.sessions.AcquireOpaque(capability, identity.UID)
	if err != nil {
		s.writeSessionError(connection, frame.StreamID, err)
		return
	}
	defer lease.Release()
	registration, ok := lease.BrokerRegistration()
	if !ok || registration.Binding.Policy.Protocol != contract.SSHProtocol || registration.Binding.SSH == nil || peer.ValidateRuntime(identity, registration.RuntimeUID) != nil {
		s.writeDataError(connection, frame.StreamID, "session_denied", "the vault use session does not permit SSH signing")
		return
	}
	secret, err := s.controls.authorize(ctx, lease, capability)
	if err != nil || secret == nil || !lease.StillValid() {
		if secret != nil {
			secret.Destroy()
		}
		s.writeAuthorisationError(connection, frame.StreamID, err)
		return
	}
	defer secret.Destroy()
	var signature wire.SSHSignature
	err = data.Use(func(value []byte) error {
		var signErr error
		signature, signErr = signSSH(*registration.Binding.SSH, request, value, secret)
		return signErr
	})
	if err != nil {
		clear(signature.PublicKey)
		clear(signature.Signature)
		s.writeDataError(connection, frame.StreamID, "signing_denied", "the SSH signing request was denied")
		return
	}
	defer clear(signature.PublicKey)
	defer clear(signature.Signature)
	_ = protocol.WriteJSON(connection, protocol.KindSSHSignature, frame.StreamID, signature, s.config.ProtocolLimits)
}

func (s *Server) readDataOpaque(
	connection net.Conn,
	kind protocol.Kind,
	streamID uint64,
	limits protocol.Limits,
) (*opaque.Bytes, error) {
	frame, err := protocol.ReadFrame(connection, limits)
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

func (s *Server) writeSessionError(connection net.Conn, streamID uint64, err error) {
	switch {
	case errors.Is(err, session.ErrConcurrencyLimit), errors.Is(err, session.ErrRequestLimit), errors.Is(err, session.ErrRateLimit):
		s.writeDataError(connection, streamID, "session_limited", "the vault use session limit has been reached")
	case errors.Is(err, session.ErrExpired):
		s.writeDataError(connection, streamID, "session_expired", "the vault use session has expired")
	default:
		s.writeDataError(connection, streamID, "session_invalid", "the vault use session is invalid or revoked")
	}
}

// writeAuthorisationError says whether the gateway refused the operation or could not be asked, since only
// the second is worth trying again unchanged.
func (s *Server) writeAuthorisationError(connection net.Conn, streamID uint64, err error) {
	switch {
	case errors.Is(err, errSessionExpired):
		s.writeDataError(connection, streamID, "session_expired", "the vault use session has expired")
	case errors.Is(err, errAuthorisationTimeout):
		s.writeDataError(connection, streamID, "authorisation_timeout", "the gateway was too busy to authorise this operation in time; run the command again")
	case errors.Is(err, errNoControl):
		s.writeDataError(connection, streamID, "authorisation_unavailable", "the gateway is not connected to the vault broker; run the command again in a moment")
	default:
		s.writeDataError(connection, streamID, "authorisation_failed", "the gateway did not authorise this operation")
	}
}

func (s *Server) writeHTTPError(connection net.Conn, streamID uint64, err error) {
	code, message := httpbroker.PublicError(err)
	s.writeDataError(connection, streamID, code, message)
}

func (s *Server) writeDataError(connection net.Conn, streamID uint64, code, message string) {
	_ = protocol.WriteJSON(connection, protocol.KindError, streamID, wire.Error{Code: code, Message: message}, s.config.ProtocolLimits)
}
