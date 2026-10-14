package protocol

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
)

const (
	Version    uint8 = 1
	HeaderSize       = 20
)

var magic = [4]byte{'E', 'V', 'L', 'T'}

var (
	ErrInvalidMagic   = errors.New("player-one-vault frame has invalid magic")
	ErrInvalidVersion = errors.New("player-one-vault frame has unsupported version")
	ErrInvalidKind    = errors.New("player-one-vault frame has invalid kind")
	ErrInvalidFlags   = errors.New("player-one-vault frame has unsupported flags")
	ErrInvalidStream  = errors.New("player-one-vault frame has invalid stream ID")
	ErrFrameTooLarge  = errors.New("player-one-vault frame exceeds its size limit")
	ErrInvalidJSON    = errors.New("player-one-vault metadata frame is invalid")
)

// Kind identifies one bounded protocol payload. Secret and capability payloads
// are deliberately distinct from JSON metadata payloads.
type Kind uint8

const (
	KindControlHello     Kind = 0x01
	KindRegisterSession  Kind = 0x02
	KindRevokeSession    Kind = 0x03
	KindAuthorizeRequest Kind = 0x04
	KindAuthorizeResult  Kind = 0x05

	KindExecuteHTTPRequest Kind = 0x10
	KindHTTPResponse       Kind = 0x11
	KindReleaseSession     Kind = 0x12
	KindStartProxy         Kind = 0x13
	KindProxyEndpoint      Kind = 0x14
	KindSignSSH            Kind = 0x15
	KindSSHSignature       Kind = 0x16
	KindResolveSecret      Kind = 0x17
	KindProxyReport        Kind = 0x18
	KindProxyReportResult  Kind = 0x19

	KindCapability Kind = 0x20
	KindSecret     Kind = 0x21
	KindBody       Kind = 0x22

	KindHealthRequest  Kind = 0x30
	KindHealthResponse Kind = 0x31

	KindAck   Kind = 0x3e
	KindError Kind = 0x3f
)

var validKinds = map[Kind]struct{}{
	KindControlHello: {}, KindRegisterSession: {}, KindRevokeSession: {},
	KindAuthorizeRequest: {}, KindAuthorizeResult: {},
	KindExecuteHTTPRequest: {}, KindHTTPResponse: {}, KindReleaseSession: {},
	KindStartProxy: {}, KindProxyEndpoint: {}, KindSignSSH: {}, KindSSHSignature: {}, KindResolveSecret: {},
	KindProxyReport: {}, KindProxyReportResult: {},
	KindCapability: {}, KindSecret: {}, KindBody: {},
	KindHealthRequest: {}, KindHealthResponse: {}, KindAck: {}, KindError: {},
}

func (k Kind) IsOpaque() bool {
	return k == KindCapability || k == KindSecret || k == KindBody
}

func (k Kind) IsMetadata() bool {
	_, ok := validKinds[k]
	return ok && !k.IsOpaque()
}

type Limits struct {
	Metadata   uint32
	Capability uint32
	Secret     uint32
	Body       uint32
}

func DefaultLimits() Limits {
	return Limits{
		Metadata:   64 * 1024,
		Capability: 1024,
		Secret:     1024 * 1024,
		Body:       64 * 1024 * 1024,
	}
}

func (l Limits) maxFor(kind Kind) uint32 {
	defaults := DefaultLimits()
	switch kind {
	case KindCapability:
		if l.Capability != 0 {
			return l.Capability
		}
		return defaults.Capability
	case KindSecret:
		if l.Secret != 0 {
			return l.Secret
		}
		return defaults.Secret
	case KindBody:
		if l.Body != 0 {
			return l.Body
		}
		return defaults.Body
	default:
		if l.Metadata != 0 {
			return l.Metadata
		}
		return defaults.Metadata
	}
}

type Frame struct {
	Kind     Kind
	Flags    uint16
	StreamID uint64
	Payload  []byte
}

func (f Frame) String() string {
	return fmt.Sprintf("player-one-vault frame kind=%d flags=%d stream=%d bytes=%d", f.Kind, f.Flags, f.StreamID, len(f.Payload))
}

func (f Frame) GoString() string { return f.String() }

func (f Frame) Format(state fmt.State, _ rune) {
	_, _ = io.WriteString(state, f.String())
}

func (f Frame) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		Kind         Kind   `json:"kind"`
		Flags        uint16 `json:"flags"`
		StreamID     uint64 `json:"streamId"`
		PayloadBytes int    `json:"payloadBytes"`
	}{
		Kind: f.Kind, Flags: f.Flags, StreamID: f.StreamID, PayloadBytes: len(f.Payload),
	})
}

func (f Frame) MarshalText() ([]byte, error) {
	return []byte(f.String()), nil
}

func (f *Frame) Clear() {
	clear(f.Payload)
	f.Payload = nil
}

func ReadFrame(r io.Reader, limits Limits) (Frame, error) {
	var header [HeaderSize]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return Frame{}, err
	}
	if !bytes.Equal(header[:4], magic[:]) {
		return Frame{}, ErrInvalidMagic
	}
	if header[4] != Version {
		return Frame{}, ErrInvalidVersion
	}
	kind := Kind(header[5])
	if _, ok := validKinds[kind]; !ok {
		return Frame{}, ErrInvalidKind
	}
	flags := binary.BigEndian.Uint16(header[6:8])
	if flags != 0 {
		return Frame{}, ErrInvalidFlags
	}
	streamID := binary.BigEndian.Uint64(header[8:16])
	if streamID == 0 {
		return Frame{}, ErrInvalidStream
	}
	length := binary.BigEndian.Uint32(header[16:20])
	if length > limits.maxFor(kind) {
		return Frame{}, ErrFrameTooLarge
	}
	payload := make([]byte, int(length))
	if _, err := io.ReadFull(r, payload); err != nil {
		clear(payload)
		return Frame{}, err
	}
	return Frame{
		Kind:     kind,
		Flags:    flags,
		StreamID: streamID,
		Payload:  payload,
	}, nil
}

func WriteFrame(w io.Writer, frame Frame, limits Limits) error {
	if _, ok := validKinds[frame.Kind]; !ok {
		return ErrInvalidKind
	}
	if frame.Flags != 0 {
		return ErrInvalidFlags
	}
	if frame.StreamID == 0 {
		return ErrInvalidStream
	}
	if uint64(len(frame.Payload)) > uint64(limits.maxFor(frame.Kind)) || len(frame.Payload) > math.MaxUint32 {
		return ErrFrameTooLarge
	}
	var header [HeaderSize]byte
	copy(header[:4], magic[:])
	header[4] = Version
	header[5] = byte(frame.Kind)
	binary.BigEndian.PutUint16(header[6:8], frame.Flags)
	binary.BigEndian.PutUint64(header[8:16], frame.StreamID)
	binary.BigEndian.PutUint32(header[16:20], uint32(len(frame.Payload)))
	if err := writeAll(w, header[:]); err != nil {
		return err
	}
	return writeAll(w, frame.Payload)
}

func EncodeJSON(kind Kind, streamID uint64, value any, limits Limits) (Frame, error) {
	if !kind.IsMetadata() {
		return Frame{}, fmt.Errorf("%w: kind %d is not metadata", ErrInvalidKind, kind)
	}
	payload, err := json.Marshal(value)
	if err != nil {
		return Frame{}, ErrInvalidJSON
	}
	frame := Frame{Kind: kind, StreamID: streamID, Payload: payload}
	if uint64(len(payload)) > uint64(limits.maxFor(kind)) {
		frame.Clear()
		return Frame{}, ErrFrameTooLarge
	}
	return frame, nil
}

func DecodeJSON(frame Frame, destination any) error {
	if !frame.Kind.IsMetadata() {
		return ErrInvalidKind
	}
	decoder := json.NewDecoder(bytes.NewReader(frame.Payload))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(destination); err != nil {
		return ErrInvalidJSON
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return ErrInvalidJSON
	}
	return nil
}

func WriteJSON(w io.Writer, kind Kind, streamID uint64, value any, limits Limits) error {
	frame, err := EncodeJSON(kind, streamID, value, limits)
	if err != nil {
		return err
	}
	defer frame.Clear()
	return WriteFrame(w, frame, limits)
}

func writeAll(w io.Writer, value []byte) error {
	for len(value) > 0 {
		written, err := w.Write(value)
		if err != nil {
			return err
		}
		if written <= 0 {
			return io.ErrShortWrite
		}
		value = value[written:]
	}
	return nil
}
