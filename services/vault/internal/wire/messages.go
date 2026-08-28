package wire

import (
	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
)

type ControlHello struct {
	Role            string `json:"role"`
	ProtocolVersion uint8  `json:"protocolVersion"`
}

type Acknowledgement struct {
	OK       bool `json:"ok"`
	Affected int  `json:"affected,omitempty"`
}

type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type RevokeSessionRequest = contract.RevokeRequest

type AuthorizationRequest struct {
	SessionID       string `json:"sessionId"`
	BindingID       string `json:"bindingId"`
	ItemID          string `json:"itemId"`
	ItemVersion     uint64 `json:"itemVersion"`
	PolicyEpoch     uint64 `json:"policyEpoch"`
	BindingRevision uint64 `json:"bindingRevision"`
	PrincipalID     string `json:"principalId"`
	RuntimeIdentity string `json:"runtimeIdentity"`
	ProjectID       string `json:"projectId,omitempty"`
	Consumer        string `json:"consumer"`
	Purpose         string `json:"purpose"`
}

type AuthorizationResult struct {
	Allowed         bool   `json:"allowed"`
	SessionID       string `json:"sessionId"`
	ItemVersion     uint64 `json:"itemVersion"`
	PolicyEpoch     uint64 `json:"policyEpoch"`
	BindingRevision uint64 `json:"bindingRevision"`
	DenialCode      string `json:"denialCode,omitempty"`
}

type ExecuteHTTPRequest struct {
	Method    string            `json:"method"`
	URL       string            `json:"url"`
	Headers   []contract.Header `json:"headers"`
	BodyBytes uint32            `json:"bodyBytes"`
	TimeoutMs int64             `json:"timeoutMs,omitempty"`
}

type StartProxyRequest struct{}

// ProxyEndpoint contains public, child-specific compatibility data. The
// session capability is deliberately never echoed by the broker.
type ProxyEndpoint struct {
	URL        string   `json:"url"`
	Marker     string   `json:"marker"`
	CACertPEM  []byte   `json:"caCertPem"`
	EnvAliases []string `json:"envAliases"`
}

type ProxyReportRequest struct{}

// ProxyDenial mirrors httpbroker.ProxyDenial for the data socket: one
// distinct request shape the compatibility proxy refused, with no query
// strings, bodies or credential material.
type ProxyDenial struct {
	Method    string `json:"method,omitempty"`
	Authority string `json:"authority"`
	Path      string `json:"path,omitempty"`
	Reason    string `json:"reason"`
	Count     int    `json:"count"`
}

// ProxyReport lets the helper echo policy denials to the child's stderr
// after the wrapped command finishes.
type ProxyReport struct {
	Denied []ProxyDenial `json:"denied,omitempty"`
}

type SSHSignRequest struct {
	Host          string `json:"host"`
	Port          uint16 `json:"port"`
	User          string `json:"user"`
	HostKeySHA256 string `json:"hostKeySha256"`
	DataBytes     uint32 `json:"dataBytes"`
}

type SSHSignature struct {
	Algorithm string `json:"algorithm"`
	PublicKey []byte `json:"publicKey"`
	Signature []byte `json:"signature"`
}

// ResolveSecretRequest identifies the immutable item ref being replaced in
// child argv. The separate opaque capability selects and authorises the use.
type ResolveSecretRequest struct {
	ItemID string `json:"itemId"`
}

// ReleaseSessionRequest is sent by an untrusted runtime over the data socket.
// The capability remains in its own opaque frame.
type ReleaseSessionRequest struct {
	SessionID string `json:"sessionId"`
}

type HTTPResponse struct {
	StatusCode int               `json:"statusCode"`
	Headers    []contract.Header `json:"headers,omitempty"`
	BodyBytes  uint32            `json:"bodyBytes"`
}

type HealthRequest struct{}

type HealthResponse struct {
	Status          string `json:"status"`
	ProtocolVersion uint8  `json:"protocolVersion"`
	StartedAt       int64  `json:"startedAt"`
}
