package protocol

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestFrameRoundTripDoesNotFormatPayload(t *testing.T) {
	secret := []byte("never-print-this-value")
	var wire bytes.Buffer
	input := Frame{Kind: KindSecret, StreamID: 42, Payload: append([]byte(nil), secret...)}
	if err := WriteFrame(&wire, input, DefaultLimits()); err != nil {
		t.Fatalf("write frame: %v", err)
	}
	output, err := ReadFrame(&wire, DefaultLimits())
	if err != nil {
		t.Fatalf("read frame: %v", err)
	}
	defer output.Clear()
	if output.Kind != input.Kind || output.StreamID != input.StreamID || !bytes.Equal(output.Payload, secret) {
		t.Fatalf("round trip mismatch: %s", output)
	}
	if !output.Kind.IsOpaque() {
		t.Fatal("secret frame was not marked opaque")
	}
	for _, formatted := range []string{fmt.Sprint(output), fmt.Sprintf("%+v", output), fmt.Sprintf("%#v", output)} {
		if strings.Contains(formatted, string(secret)) {
			t.Fatal("frame formatting exposed opaque payload")
		}
	}
	encoded, err := json.Marshal(output)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(encoded, secret) || !bytes.Contains(encoded, []byte(`"payloadBytes"`)) {
		t.Fatalf("frame JSON exposed or omitted opaque payload metadata: %s", encoded)
	}
}

func TestFrameRejectsOversizeBeforeReadingPayload(t *testing.T) {
	header := make([]byte, HeaderSize)
	copy(header[:4], magic[:])
	header[4] = Version
	header[5] = byte(KindSecret)
	binary.BigEndian.PutUint64(header[8:16], 1)
	binary.BigEndian.PutUint32(header[16:20], 513)
	limits := DefaultLimits()
	limits.Secret = 512
	_, err := ReadFrame(bytes.NewReader(header), limits)
	if !errors.Is(err, ErrFrameTooLarge) {
		t.Fatalf("expected frame-too-large error, got %v", err)
	}
}

func TestFrameRejectsZeroStreamBeforeReadingPayload(t *testing.T) {
	header := make([]byte, HeaderSize)
	copy(header[:4], magic[:])
	header[4] = Version
	header[5] = byte(KindBody)
	binary.BigEndian.PutUint32(header[16:20], 4096)

	_, err := ReadFrame(bytes.NewReader(header), Limits{Body: 4096})
	if !errors.Is(err, ErrInvalidStream) {
		t.Fatalf("expected invalid-stream error before payload read, got %v", err)
	}
}

func TestMetadataJSONIsStrictAndOpaqueKindsRejectJSON(t *testing.T) {
	type message struct {
		Name string `json:"name"`
	}
	frame, err := EncodeJSON(KindAck, 1, message{Name: "ok"}, DefaultLimits())
	if err != nil {
		t.Fatal(err)
	}
	defer frame.Clear()
	var decoded message
	if err := DecodeJSON(frame, &decoded); err != nil || decoded.Name != "ok" {
		t.Fatalf("decode metadata: value=%#v err=%v", decoded, err)
	}
	unknown := Frame{Kind: KindAck, Payload: []byte(`{"name":"ok","extra":true}`)}
	if err := DecodeJSON(unknown, &decoded); !errors.Is(err, ErrInvalidJSON) {
		t.Fatalf("expected unknown field rejection, got %v", err)
	}
	if _, err := EncodeJSON(KindSecret, 1, json.RawMessage(`"secret"`), DefaultLimits()); !errors.Is(err, ErrInvalidKind) {
		t.Fatalf("expected opaque JSON rejection, got %v", err)
	}
}

func FuzzReadFrame(f *testing.F) {
	var valid bytes.Buffer
	_ = WriteFrame(&valid, Frame{Kind: KindAck, StreamID: 1, Payload: []byte(`{"ok":true}`)}, DefaultLimits())
	f.Add(valid.Bytes())
	f.Add([]byte("EVLT"))
	f.Add([]byte{})
	f.Fuzz(func(t *testing.T, input []byte) {
		limits := Limits{Metadata: 4096, Capability: 256, Secret: 4096, Body: 4096}
		frame, err := ReadFrame(bytes.NewReader(input), limits)
		if err == nil {
			defer frame.Clear()
			if len(frame.Payload) > 4096 {
				t.Fatalf("decoder exceeded configured bound: %d", len(frame.Payload))
			}
		}
	})
}
