package dataclient

import (
	"context"
	"errors"
	"net"
	"strings"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
	"github.com/agency-agent/easy/native/easy-vault/internal/protocol"
	"github.com/agency-agent/easy/native/easy-vault/internal/wire"
)

var (
	ErrInvalidRequest = errors.New("easy-vault data request is invalid")
	ErrUnavailable    = errors.New("easy-vault data socket is unavailable")
	ErrProtocol       = errors.New("easy-vault data response is invalid")
)

type RemoteError struct {
	Code    string
	Message string
}

func (e *RemoteError) Error() string {
	if e == nil || e.Message == "" {
		return "easy-vault broker rejected the request"
	}
	return e.Message
}

type dialContextFunc func(context.Context, string, string) (net.Conn, error)

// Client is the non-secret-bearing runtime interface to the broker data
// socket. Session capabilities are accepted only as opaque byte containers.
type Client struct {
	socket      string
	limits      protocol.Limits
	dialContext dialContextFunc
}

func New(socket string, limits protocol.Limits) *Client {
	dialer := &net.Dialer{}
	return &Client{socket: socket, limits: limits, dialContext: dialer.DialContext}
}

func (c *Client) Execute(
	ctx context.Context,
	capability *opaque.Bytes,
	request wire.ExecuteHTTPRequest,
	body []byte,
) (wire.HTTPResponse, []byte, error) {
	if !validCapability(capability) || len(body) > contract.MaxRequestBytes {
		return wire.HTTPResponse{}, nil, ErrInvalidRequest
	}
	request.BodyBytes = uint32(len(body))
	connection, err := c.connect(ctx)
	if err != nil {
		return wire.HTTPResponse{}, nil, err
	}
	defer connection.Close()

	const streamID uint64 = 1
	if err := protocol.WriteJSON(connection, protocol.KindExecuteHTTPRequest, streamID, request, c.limits); err != nil {
		return wire.HTTPResponse{}, nil, ErrUnavailable
	}
	if err := writeCapability(connection, streamID, capability, c.limits); err != nil {
		return wire.HTTPResponse{}, nil, ErrUnavailable
	}
	if len(body) > 0 {
		if err := protocol.WriteFrame(connection, protocol.Frame{
			Kind: protocol.KindBody, StreamID: streamID, Payload: body,
		}, c.limits); err != nil {
			return wire.HTTPResponse{}, nil, ErrUnavailable
		}
	}

	frame, err := protocol.ReadFrame(connection, c.limits)
	if err != nil {
		return wire.HTTPResponse{}, nil, ErrUnavailable
	}
	defer frame.Clear()
	if frame.StreamID != streamID {
		return wire.HTTPResponse{}, nil, ErrProtocol
	}
	if frame.Kind == protocol.KindError {
		return wire.HTTPResponse{}, nil, decodeRemoteError(frame)
	}
	if frame.Kind != protocol.KindHTTPResponse {
		return wire.HTTPResponse{}, nil, ErrProtocol
	}
	var response wire.HTTPResponse
	if protocol.DecodeJSON(frame, &response) != nil || response.StatusCode < 100 || response.StatusCode > 999 ||
		response.BodyBytes > c.maximumBodyBytes() {
		return wire.HTTPResponse{}, nil, ErrProtocol
	}
	if response.BodyBytes == 0 {
		return response, nil, nil
	}
	bodyFrame, err := protocol.ReadFrame(connection, c.limits)
	if err != nil {
		return wire.HTTPResponse{}, nil, ErrUnavailable
	}
	if bodyFrame.Kind != protocol.KindBody || bodyFrame.StreamID != streamID || len(bodyFrame.Payload) != int(response.BodyBytes) {
		bodyFrame.Clear()
		return wire.HTTPResponse{}, nil, ErrProtocol
	}
	responseBody := bodyFrame.Payload
	bodyFrame.Payload = nil
	return response, responseBody, nil
}

func (c *Client) Release(ctx context.Context, capability *opaque.Bytes, sessionID string) error {
	if !validCapability(capability) || !validSessionID(sessionID) {
		return ErrInvalidRequest
	}
	connection, err := c.connect(ctx)
	if err != nil {
		return err
	}
	defer connection.Close()

	const streamID uint64 = 1
	request := wire.ReleaseSessionRequest{SessionID: sessionID}
	if err := protocol.WriteJSON(connection, protocol.KindReleaseSession, streamID, request, c.limits); err != nil {
		return ErrUnavailable
	}
	if err := writeCapability(connection, streamID, capability, c.limits); err != nil {
		return ErrUnavailable
	}
	frame, err := protocol.ReadFrame(connection, c.limits)
	if err != nil {
		return ErrUnavailable
	}
	defer frame.Clear()
	if frame.StreamID != streamID {
		return ErrProtocol
	}
	if frame.Kind == protocol.KindError {
		return decodeRemoteError(frame)
	}
	if frame.Kind != protocol.KindAck {
		return ErrProtocol
	}
	var acknowledgement wire.Acknowledgement
	if protocol.DecodeJSON(frame, &acknowledgement) != nil || !acknowledgement.OK || acknowledgement.Affected != 1 {
		return ErrProtocol
	}
	return nil
}

func (c *Client) StartProxy(ctx context.Context, capability *opaque.Bytes) (wire.ProxyEndpoint, error) {
	if !validCapability(capability) {
		return wire.ProxyEndpoint{}, ErrInvalidRequest
	}
	connection, err := c.connect(ctx)
	if err != nil {
		return wire.ProxyEndpoint{}, err
	}
	defer connection.Close()
	const streamID uint64 = 1
	if err := protocol.WriteJSON(connection, protocol.KindStartProxy, streamID, wire.StartProxyRequest{}, c.limits); err != nil ||
		writeCapability(connection, streamID, capability, c.limits) != nil {
		return wire.ProxyEndpoint{}, ErrUnavailable
	}
	frame, err := protocol.ReadFrame(connection, c.limits)
	if err != nil {
		return wire.ProxyEndpoint{}, ErrUnavailable
	}
	defer frame.Clear()
	if frame.StreamID != streamID {
		return wire.ProxyEndpoint{}, ErrProtocol
	}
	if frame.Kind == protocol.KindError {
		return wire.ProxyEndpoint{}, decodeRemoteError(frame)
	}
	var endpoint wire.ProxyEndpoint
	if frame.Kind != protocol.KindProxyEndpoint || protocol.DecodeJSON(frame, &endpoint) != nil || endpoint.URL == "" || endpoint.Marker == "" || len(endpoint.CACertPEM) == 0 {
		return wire.ProxyEndpoint{}, ErrProtocol
	}
	return endpoint, nil
}

// ProxyReport fetches the policy denials this session's compatibility proxies
// recorded. Callers treat every failure as "no report": an older broker
// rejects the frame kind and the helper's diagnostic simply stays silent.
func (c *Client) ProxyReport(ctx context.Context, capability *opaque.Bytes) (wire.ProxyReport, error) {
	if !validCapability(capability) {
		return wire.ProxyReport{}, ErrInvalidRequest
	}
	connection, err := c.connect(ctx)
	if err != nil {
		return wire.ProxyReport{}, err
	}
	defer connection.Close()
	const streamID uint64 = 1
	if err := protocol.WriteJSON(connection, protocol.KindProxyReport, streamID, wire.ProxyReportRequest{}, c.limits); err != nil ||
		writeCapability(connection, streamID, capability, c.limits) != nil {
		return wire.ProxyReport{}, ErrUnavailable
	}
	frame, err := protocol.ReadFrame(connection, c.limits)
	if err != nil {
		return wire.ProxyReport{}, ErrUnavailable
	}
	defer frame.Clear()
	if frame.StreamID != streamID {
		return wire.ProxyReport{}, ErrProtocol
	}
	if frame.Kind == protocol.KindError {
		return wire.ProxyReport{}, decodeRemoteError(frame)
	}
	var report wire.ProxyReport
	if frame.Kind != protocol.KindProxyReportResult || protocol.DecodeJSON(frame, &report) != nil {
		return wire.ProxyReport{}, ErrProtocol
	}
	return report, nil
}

func (c *Client) SignSSH(ctx context.Context, capability *opaque.Bytes, request wire.SSHSignRequest, data []byte) (wire.SSHSignature, error) {
	if !validCapability(capability) || len(data) == 0 || len(data) > contract.MaxRequestBytes {
		return wire.SSHSignature{}, ErrInvalidRequest
	}
	request.DataBytes = uint32(len(data))
	connection, err := c.connect(ctx)
	if err != nil {
		return wire.SSHSignature{}, err
	}
	defer connection.Close()
	const streamID uint64 = 1
	if protocol.WriteJSON(connection, protocol.KindSignSSH, streamID, request, c.limits) != nil ||
		writeCapability(connection, streamID, capability, c.limits) != nil ||
		protocol.WriteFrame(connection, protocol.Frame{Kind: protocol.KindBody, StreamID: streamID, Payload: data}, c.limits) != nil {
		return wire.SSHSignature{}, ErrUnavailable
	}
	frame, err := protocol.ReadFrame(connection, c.limits)
	if err != nil {
		return wire.SSHSignature{}, ErrUnavailable
	}
	defer frame.Clear()
	if frame.StreamID != streamID {
		return wire.SSHSignature{}, ErrProtocol
	}
	if frame.Kind == protocol.KindError {
		return wire.SSHSignature{}, decodeRemoteError(frame)
	}
	var signature wire.SSHSignature
	if frame.Kind != protocol.KindSSHSignature || protocol.DecodeJSON(frame, &signature) != nil || signature.Algorithm == "" || len(signature.Signature) == 0 || len(signature.PublicKey) == 0 {
		return wire.SSHSignature{}, ErrProtocol
	}
	return signature, nil
}

func (c *Client) ResolveSecret(
	ctx context.Context,
	capability *opaque.Bytes,
	itemID string,
) (*opaque.Bytes, error) {
	if !validCapability(capability) || !validItemID(itemID) {
		return nil, ErrInvalidRequest
	}
	connection, err := c.connect(ctx)
	if err != nil {
		return nil, err
	}
	defer connection.Close()
	const streamID uint64 = 1
	if protocol.WriteJSON(connection, protocol.KindResolveSecret, streamID, wire.ResolveSecretRequest{ItemID: itemID}, c.limits) != nil ||
		writeCapability(connection, streamID, capability, c.limits) != nil {
		return nil, ErrUnavailable
	}
	frame, err := protocol.ReadFrame(connection, c.limits)
	if err != nil {
		return nil, ErrUnavailable
	}
	if frame.StreamID != streamID {
		frame.Clear()
		return nil, ErrProtocol
	}
	if frame.Kind == protocol.KindError {
		defer frame.Clear()
		return nil, decodeRemoteError(frame)
	}
	if frame.Kind != protocol.KindSecret || len(frame.Payload) == 0 {
		frame.Clear()
		return nil, ErrProtocol
	}
	value := opaque.Take(frame.Payload)
	frame.Payload = nil
	return value, nil
}

func (c *Client) connect(ctx context.Context) (net.Conn, error) {
	if c == nil || c.socket == "" || c.dialContext == nil {
		return nil, ErrInvalidRequest
	}
	connection, err := c.dialContext(ctx, "unix", c.socket)
	if err != nil {
		return nil, ErrUnavailable
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = connection.SetDeadline(deadline)
	}
	stop := context.AfterFunc(ctx, func() {
		_ = connection.SetDeadline(time.Now())
	})
	return &cancelAwareConn{Conn: connection, stop: stop}, nil
}

func (c *Client) maximumBodyBytes() uint32 {
	if c != nil && c.limits.Body != 0 {
		return c.limits.Body
	}
	return protocol.DefaultLimits().Body
}

type cancelAwareConn struct {
	net.Conn
	stop func() bool
}

func (c *cancelAwareConn) Close() error {
	if c.stop != nil {
		c.stop()
	}
	return c.Conn.Close()
}

func writeCapability(connection net.Conn, streamID uint64, capability *opaque.Bytes, limits protocol.Limits) error {
	return capability.Use(func(value []byte) error {
		return protocol.WriteFrame(connection, protocol.Frame{
			Kind: protocol.KindCapability, StreamID: streamID, Payload: value,
		}, limits)
	})
}

func decodeRemoteError(frame protocol.Frame) error {
	var response wire.Error
	if protocol.DecodeJSON(frame, &response) != nil || response.Code == "" || response.Message == "" ||
		strings.ContainsAny(response.Code, "\r\n\x00") || strings.ContainsAny(response.Message, "\r\n\x00") {
		return ErrProtocol
	}
	return &RemoteError{Code: response.Code, Message: response.Message}
}

func validCapability(capability *opaque.Bytes) bool {
	return capability != nil && capability.Len() >= 16 && capability.Len() <= int(protocol.DefaultLimits().Capability)
}

func validSessionID(value string) bool {
	return value != "" && len(value) <= 500 && !strings.ContainsAny(value, "\r\n\x00")
}

func validItemID(value string) bool {
	return value != "" && len(value) <= 200 && !strings.ContainsAny(value, "{}\r\n\x00")
}
