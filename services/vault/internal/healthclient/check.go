package healthclient

import (
	"context"
	"errors"
	"net"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/protocol"
	"github.com/agency-agent/easy/native/easy-vault/internal/wire"
)

var ErrUnhealthy = errors.New("easy-vault broker health response is invalid")

func Check(ctx context.Context, socket string, limits protocol.Limits) (wire.HealthResponse, error) {
	if socket == "" {
		return wire.HealthResponse{}, ErrUnhealthy
	}
	connection, err := (&net.Dialer{}).DialContext(ctx, "unix", socket)
	if err != nil {
		return wire.HealthResponse{}, ErrUnhealthy
	}
	defer connection.Close()
	if deadline, ok := ctx.Deadline(); ok {
		_ = connection.SetDeadline(deadline)
	}
	const streamID uint64 = 1
	if err := protocol.WriteJSON(connection, protocol.KindHealthRequest, streamID, wire.HealthRequest{}, limits); err != nil {
		return wire.HealthResponse{}, ErrUnhealthy
	}
	frame, err := protocol.ReadFrame(connection, limits)
	if err != nil {
		return wire.HealthResponse{}, ErrUnhealthy
	}
	defer frame.Clear()
	if frame.Kind != protocol.KindHealthResponse || frame.StreamID != streamID {
		return wire.HealthResponse{}, ErrUnhealthy
	}
	var response wire.HealthResponse
	if protocol.DecodeJSON(frame, &response) != nil || response.Status != "ok" ||
		response.ProtocolVersion != protocol.Version || response.StartedAt <= 0 ||
		time.UnixMilli(response.StartedAt).After(time.Now().Add(time.Minute)) {
		return wire.HealthResponse{}, ErrUnhealthy
	}
	return response, nil
}
