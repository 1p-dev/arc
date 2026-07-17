package dataclient

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"testing"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
	"github.com/agency-agent/easy/native/easy-vault/internal/protocol"
	"github.com/agency-agent/easy/native/easy-vault/internal/wire"
)

func TestExecuteKeepsCapabilityOutOfMetadata(t *testing.T) {
	limits := protocol.DefaultLimits()
	clientSide, brokerSide := net.Pipe()
	defer brokerSide.Close()
	client := New("test-data-socket", limits)
	client.dialContext = func(context.Context, string, string) (net.Conn, error) {
		return clientSide, nil
	}
	capabilityBytes := []byte("opaque-session-capability-for-test")
	capability := opaque.New(capabilityBytes)
	defer capability.Destroy()
	requestBody := []byte(`{"query":"safe"}`)
	responseBody := []byte(`{"ok":true}`)
	serverResult := make(chan error, 1)
	go func() {
		serverResult <- serveExecuteFixture(brokerSide, limits, capabilityBytes, requestBody, responseBody)
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	metadata, body, err := client.Execute(ctx, capability, wire.ExecuteHTTPRequest{
		Method: "POST", URL: "https://api.example.com/v1/check",
		Headers: []contract.Header{{Name: "Content-Type", Value: "application/json"}},
	}, requestBody)
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	defer clear(body)
	if metadata.StatusCode != 200 || !bytes.Equal(body, responseBody) {
		t.Fatalf("unexpected response: metadata=%#v body=%q", metadata, body)
	}
	if err := <-serverResult; err != nil {
		t.Fatal(err)
	}
}

func serveExecuteFixture(
	connection net.Conn,
	limits protocol.Limits,
	capability, requestBody, responseBody []byte,
) error {
	metadataFrame, err := protocol.ReadFrame(connection, limits)
	if err != nil {
		return err
	}
	defer metadataFrame.Clear()
	if metadataFrame.Kind != protocol.KindExecuteHTTPRequest || bytes.Contains(metadataFrame.Payload, capability) {
		return fmt.Errorf("execute metadata contains the capability or has the wrong kind")
	}
	var request wire.ExecuteHTTPRequest
	if protocol.DecodeJSON(metadataFrame, &request) != nil || request.BodyBytes != uint32(len(requestBody)) {
		return fmt.Errorf("execute metadata is invalid")
	}
	capabilityFrame, err := protocol.ReadFrame(connection, limits)
	if err != nil {
		return err
	}
	defer capabilityFrame.Clear()
	if capabilityFrame.Kind != protocol.KindCapability || capabilityFrame.StreamID != metadataFrame.StreamID ||
		!bytes.Equal(capabilityFrame.Payload, capability) {
		return fmt.Errorf("capability frame is invalid")
	}
	bodyFrame, err := protocol.ReadFrame(connection, limits)
	if err != nil {
		return err
	}
	defer bodyFrame.Clear()
	if bodyFrame.Kind != protocol.KindBody || bodyFrame.StreamID != metadataFrame.StreamID ||
		!bytes.Equal(bodyFrame.Payload, requestBody) {
		return fmt.Errorf("body frame is invalid")
	}
	if err := protocol.WriteJSON(connection, protocol.KindHTTPResponse, metadataFrame.StreamID, wire.HTTPResponse{
		StatusCode: 200, BodyBytes: uint32(len(responseBody)),
	}, limits); err != nil {
		return err
	}
	return protocol.WriteFrame(connection, protocol.Frame{
		Kind: protocol.KindBody, StreamID: metadataFrame.StreamID, Payload: responseBody,
	}, limits)
}

func TestReleaseUsesCapabilityFrameAndRequiresAcknowledgement(t *testing.T) {
	limits := protocol.DefaultLimits()
	clientSide, brokerSide := net.Pipe()
	defer brokerSide.Close()
	client := New("test-data-socket", limits)
	client.dialContext = func(context.Context, string, string) (net.Conn, error) {
		return clientSide, nil
	}
	capabilityBytes := []byte("opaque-release-capability-for-test")
	capability := opaque.New(capabilityBytes)
	defer capability.Destroy()
	serverResult := make(chan error, 1)
	go func() {
		metadata, err := protocol.ReadFrame(brokerSide, limits)
		if err != nil {
			serverResult <- err
			return
		}
		defer metadata.Clear()
		var request wire.ReleaseSessionRequest
		if metadata.Kind != protocol.KindReleaseSession || bytes.Contains(metadata.Payload, capabilityBytes) ||
			protocol.DecodeJSON(metadata, &request) != nil || request.SessionID != "session-1" {
			serverResult <- fmt.Errorf("release metadata is invalid")
			return
		}
		capabilityFrame, err := protocol.ReadFrame(brokerSide, limits)
		if err != nil {
			serverResult <- err
			return
		}
		defer capabilityFrame.Clear()
		if capabilityFrame.Kind != protocol.KindCapability || !bytes.Equal(capabilityFrame.Payload, capabilityBytes) {
			serverResult <- fmt.Errorf("release capability frame is invalid")
			return
		}
		err = protocol.WriteJSON(brokerSide, protocol.KindAck, metadata.StreamID, wire.Acknowledgement{OK: true, Affected: 1}, limits)
		serverResult <- err
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := client.Release(ctx, capability, "session-1"); err != nil {
		t.Fatalf("release: %v", err)
	}
	if err := <-serverResult; err != nil {
		t.Fatal(err)
	}
}
