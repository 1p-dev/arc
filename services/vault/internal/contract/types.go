package contract

import (
	"errors"
	"fmt"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	MaxPolicyBytes = 64 * 1024
	// 256 MiB (#578). While the compatibility proxy buffered the whole body in
	// memory this was a memory budget and 16 MiB was the right size for one. The
	// body now streams, so this is a policy ceiling, sized for the single-request
	// and multipart uploads the gws CLI sends to Drive; above it the documented
	// path is uploadType=resumable. The structured lane still frames its body
	// over the control protocol and keeps its own per-frame accounting.
	MaxRequestBytes             = 256 * 1024 * 1024
	MaxResponseBytes            = 64 * 1024 * 1024
	MaxRequests                 = 1_000_000
	MaxRequestsPerMinute        = 100_000
	MaxConcurrentRequests       = 64
	MaxIdleTimeoutMilliseconds  = 30 * 60 * 1000
	MaxTotalTimeoutMilliseconds = 24 * 60 * 60 * 1000
	MaxPublicTargets            = 8
	MaxPublicTargetPathPrefixes = 32
	MaxTokenFreeLinkRules       = 16
	MaxTokenFreeLinkKeys        = 32
	MaxTokenFreeLinkKeyBytes    = 128
	MaxTokenFreeLinkPathBytes   = 256

	HTTPTransportStructured  = "structured"
	HTTPTransportProxy       = "proxy"
	HTTPInjectionBearer      = "bearer"
	HTTPInjectionHeader      = "header"
	HTTPInjectionBasic       = "basic"
	HTTPInjectionQuery       = "query"
	HTTPInjectionPath        = "path"
	HTTPInjectionJSONPointer = "json-pointer"
	HTTPResponseFull         = "full"
	HTTPResponseMetadata     = "metadata"
	HTTPResponseNone         = "none"
	CommandProtocol          = "command"
	SSHProtocol              = "ssh-sign"
)

var tokenPattern = regexp.MustCompile(`^[!#$%&'*+.^_` + "`" + `|~0-9A-Za-z-]+$`)

type Header struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type HTTPInjection struct {
	Type     string `json:"type"`
	Header   string `json:"header,omitempty"`
	Name     string `json:"name,omitempty"`
	Username string `json:"username,omitempty"`
	Marker   string `json:"marker,omitempty"`
	Pointer  string `json:"pointer,omitempty"`
}

// HTTPPublicTarget names one additional credential-free destination the
// compatibility proxy may serve read-only. It exists for public protocol
// metadata a CLI must fetch before it can call the credentialed API (for
// example Google's discovery documents); the broker never injects or even
// forwards credentials on this lane.
type HTTPPublicTarget struct {
	Host         string   `json:"host"`
	Port         uint16   `json:"port"`
	Methods      []string `json:"methods"`
	PathPrefixes []string `json:"pathPrefixes"`
}

// HTTPTokenFreeLinkRule names JSON keys in an upstream API response whose
// values carry a pre-signed or token-free link that opens file content without
// the connection's token. The broker replaces those values before returning the
// response so commands using `connections use` obey the same rule as
// `connections request`.
type HTTPTokenFreeLinkRule struct {
	Keys        []string `json:"keys"`
	OnPathsWith string   `json:"onPathsWith,omitempty"`
}

type HTTPPolicy struct {
	Protocol                 string                  `json:"protocol"`
	Transport                string                  `json:"transport"`
	Scheme                   string                  `json:"scheme"`
	Host                     string                  `json:"host"`
	Port                     uint16                  `json:"port"`
	Methods                  []string                `json:"methods"`
	PathPrefixes             []string                `json:"pathPrefixes"`
	PublicTargets            []HTTPPublicTarget      `json:"publicTargets,omitempty"`
	TokenFreeLinks           []HTTPTokenFreeLinkRule `json:"tokenFreeLinks,omitempty"`
	Injection                HTTPInjection           `json:"injection"`
	EnvAliases               []string                `json:"envAliases"`
	AllowPrivateNetwork      bool                    `json:"allowPrivateNetwork"`
	AllowSameOriginRedirects bool                    `json:"allowSameOriginRedirects"`
	MaxRequestBytes          int64                   `json:"maxRequestBytes"`
	MaxResponseBytes         int64                   `json:"maxResponseBytes"`
	ResponseMode             string                  `json:"responseMode"`
}

// SSHPolicy deliberately describes one SSH authority. It is not a generic
// network escape hatch: a signing request must name this exact user, host,
// port and server host key.
type SSHPolicy struct {
	Host          string `json:"host"`
	Port          uint16 `json:"port"`
	User          string `json:"user"`
	HostKeySHA256 string `json:"hostKeySha256"`
	MaxDataBytes  int64  `json:"maxDataBytes"`
}

type UseLimits struct {
	MaxRequests           uint64 `json:"maxRequests,omitempty"`
	RequestsPerMinute     uint64 `json:"requestsPerMinute,omitempty"`
	MaxConcurrentRequests uint32 `json:"maxConcurrentRequests"`
}

type UseBinding struct {
	ID                 string     `json:"id"`
	ItemID             string     `json:"itemId"`
	CreatedItemVersion uint64     `json:"createdItemVersion"`
	PolicyEpoch        uint64     `json:"policyEpoch"`
	Revision           uint64     `json:"revision"`
	ProjectID          string     `json:"projectId,omitempty"`
	PrincipalType      string     `json:"principalType"`
	PrincipalID        string     `json:"principalId,omitempty"`
	Consumer           string     `json:"consumer"`
	Purpose            string     `json:"purpose"`
	Policy             HTTPPolicy `json:"policy"`
	SSH                *SSHPolicy `json:"ssh,omitempty"`
	Limits             UseLimits  `json:"limits"`
	IdleTimeoutMs      int64      `json:"idleTimeoutMs"`
	AbsoluteTimeoutMs  int64      `json:"absoluteTimeoutMs"`
	CreatedAt          int64      `json:"createdAt"`
	ExpiresAt          *int64     `json:"expiresAt,omitempty"`
	RevokedAt          *int64     `json:"revokedAt,omitempty"`
}

type UseSession struct {
	ID              string `json:"id"`
	BindingID       string `json:"bindingId"`
	ItemID          string `json:"itemId"`
	ItemVersion     uint64 `json:"itemVersion"`
	PolicyEpoch     uint64 `json:"policyEpoch"`
	BindingRevision uint64 `json:"bindingRevision"`
	PrincipalID     string `json:"principalId"`
	RuntimeIdentity string `json:"runtimeIdentity"`
	AgentID         string `json:"agentId,omitempty"`
	ProjectID       string `json:"projectId,omitempty"`
	Consumer        string `json:"consumer"`
	Purpose         string `json:"purpose"`
	CreatedAt       int64  `json:"createdAt"`
	LastUsedAt      int64  `json:"lastUsedAt"`
	IdleExpiresAt   int64  `json:"idleExpiresAt"`
	ExpiresAt       int64  `json:"expiresAt"`
}

// SessionRegistration combines the shared runtime contract with the numeric
// Linux identity derived by the trusted runtime provisioner.
type BrokerSessionRegistration struct {
	Session    UseSession `json:"session"`
	Binding    UseBinding `json:"binding"`
	RuntimeUID uint32     `json:"runtimeUid"`
}

type RevokeScope string

const (
	RevokeSession RevokeScope = "session"
	RevokeBinding RevokeScope = "binding"
	RevokeItem    RevokeScope = "item"
)

type RevokeRequest struct {
	Scope RevokeScope `json:"scope"`
	ID    string      `json:"id"`
}

type AuthorizationGrant struct {
	SessionID       string
	ItemVersion     uint64
	PolicyEpoch     uint64
	BindingRevision uint64
}

func (p HTTPPolicy) Validate() error {
	if p.Protocol != "http" {
		return errors.New("only HTTP vault use policies are supported")
	}
	if p.Transport != "structured" && p.Transport != "proxy" {
		return errors.New("HTTP policy transport is invalid")
	}
	if p.Scheme != "http" && p.Scheme != "https" {
		return errors.New("HTTP policy scheme is invalid")
	}
	if err := validateHost(p.Host); err != nil {
		return err
	}
	if p.Port == 0 {
		return errors.New("HTTP policy port is invalid")
	}
	if len(p.Methods) == 0 || len(p.Methods) > 32 {
		return errors.New("HTTP policy methods are invalid")
	}
	seenMethods := make(map[string]struct{}, len(p.Methods))
	for _, method := range p.Methods {
		if method != strings.ToUpper(method) || !tokenPattern.MatchString(method) {
			return errors.New("HTTP policy method is invalid")
		}
		if _, found := seenMethods[method]; found {
			return errors.New("HTTP policy methods contain a duplicate")
		}
		seenMethods[method] = struct{}{}
	}
	if len(p.PathPrefixes) == 0 || len(p.PathPrefixes) > 128 {
		return errors.New("HTTP policy path prefixes are invalid")
	}
	for _, prefix := range p.PathPrefixes {
		if err := validatePath(prefix); err != nil {
			return errors.New("HTTP policy path prefix is invalid")
		}
	}
	if len(p.PublicTargets) > MaxPublicTargets {
		return errors.New("HTTP policy public targets are invalid")
	}
	for _, target := range p.PublicTargets {
		if err := target.validate(); err != nil {
			return err
		}
	}
	if len(p.TokenFreeLinks) > MaxTokenFreeLinkRules {
		return errors.New("HTTP policy token-free link rules are invalid")
	}
	for _, rule := range p.TokenFreeLinks {
		if err := rule.validate(); err != nil {
			return err
		}
	}
	if len(p.EnvAliases) > 128 {
		return errors.New("HTTP policy environment aliases are invalid")
	}
	for _, alias := range p.EnvAliases {
		if len(alias) == 0 || len(alias) > 128 || !isEnvironmentName(alias) {
			return errors.New("HTTP policy environment alias is invalid")
		}
	}
	if err := p.Injection.validate(); err != nil {
		return err
	}
	if p.MaxRequestBytes < 1 || p.MaxRequestBytes > MaxRequestBytes {
		return errors.New("HTTP policy request limit is invalid")
	}
	if p.MaxResponseBytes < 1 || p.MaxResponseBytes > MaxResponseBytes {
		return errors.New("HTTP policy response limit is invalid")
	}
	if p.ResponseMode != "full" && p.ResponseMode != "metadata" && p.ResponseMode != "none" {
		return errors.New("HTTP policy response mode is invalid")
	}
	return nil
}

func (p HTTPPolicy) ValidateCommand() error {
	if p.Protocol != CommandProtocol || p.Transport != "" || p.Scheme != "" || p.Host != "" ||
		p.Port != 0 || len(p.Methods) != 0 || len(p.PathPrefixes) != 0 || len(p.PublicTargets) != 0 ||
		len(p.TokenFreeLinks) != 0 ||
		p.Injection != (HTTPInjection{}) ||
		len(p.EnvAliases) != 0 || p.AllowPrivateNetwork || p.AllowSameOriginRedirects ||
		p.MaxRequestBytes != 0 || p.MaxResponseBytes != 0 || p.ResponseMode != "" {
		return errors.New("command vault use policy is invalid")
	}
	return nil
}

// The public lane forwards no credential, so it stays restricted to read-only
// methods regardless of what the credentialed policy allows.
func (t HTTPPublicTarget) validate() error {
	if err := validateHost(t.Host); err != nil {
		return errors.New("HTTP public target host is invalid")
	}
	if t.Port == 0 {
		return errors.New("HTTP public target port is invalid")
	}
	if len(t.Methods) == 0 || len(t.Methods) > 2 {
		return errors.New("HTTP public target methods are invalid")
	}
	seenMethods := make(map[string]struct{}, len(t.Methods))
	for _, method := range t.Methods {
		if method != "GET" && method != "HEAD" {
			return errors.New("HTTP public target method is invalid")
		}
		if _, found := seenMethods[method]; found {
			return errors.New("HTTP public target methods contain a duplicate")
		}
		seenMethods[method] = struct{}{}
	}
	if len(t.PathPrefixes) == 0 || len(t.PathPrefixes) > MaxPublicTargetPathPrefixes {
		return errors.New("HTTP public target path prefixes are invalid")
	}
	for _, prefix := range t.PathPrefixes {
		if err := validatePath(prefix); err != nil {
			return errors.New("HTTP public target path prefix is invalid")
		}
	}
	return nil
}

func (r HTTPTokenFreeLinkRule) validate() error {
	if len(r.Keys) == 0 || len(r.Keys) > MaxTokenFreeLinkKeys {
		return errors.New("HTTP token-free link rule keys are invalid")
	}
	seen := make(map[string]struct{}, len(r.Keys))
	for _, key := range r.Keys {
		if key == "" || len(key) > MaxTokenFreeLinkKeyBytes || !utf8.ValidString(key) {
			return errors.New("HTTP token-free link key is invalid")
		}
		for _, b := range []byte(key) {
			if b < 0x20 || b == 0x7f {
				return errors.New("HTTP token-free link key is invalid")
			}
		}
		if _, found := seen[key]; found {
			return errors.New("HTTP token-free link keys contain a duplicate")
		}
		seen[key] = struct{}{}
	}
	if r.OnPathsWith != "" {
		if len(r.OnPathsWith) > MaxTokenFreeLinkPathBytes || strings.ContainsAny(r.OnPathsWith, " \t") {
			return errors.New("HTTP token-free link path filter is invalid")
		}
		for _, b := range []byte(r.OnPathsWith) {
			if b < 0x20 || b == 0x7f {
				return errors.New("HTTP token-free link path filter is invalid")
			}
		}
		if err := validatePath(r.OnPathsWith); err != nil {
			return errors.New("HTTP token-free link path filter is invalid")
		}
	}
	return nil
}

func (p SSHPolicy) Validate() error {
	if err := validateHost(p.Host); err != nil || p.Port == 0 || invalidRequiredText(p.User, 256) ||
		len(p.HostKeySHA256) < 16 || len(p.HostKeySHA256) > 256 || strings.ContainsAny(p.HostKeySHA256, "\r\n\x00 ") ||
		p.MaxDataBytes < 1 || p.MaxDataBytes > MaxRequestBytes {
		return errors.New("SSH signing policy is invalid")
	}
	return nil
}

func (i HTTPInjection) validate() error {
	switch i.Type {
	case "bearer":
		if i.Header != "" && (!tokenPattern.MatchString(i.Header) || forbiddenInjectionHeader(i.Header)) {
			return errors.New("HTTP bearer injection header is invalid")
		}
	case "header":
		if !tokenPattern.MatchString(i.Name) || forbiddenInjectionHeader(i.Name) {
			return errors.New("HTTP injection name is invalid")
		}
	case "query":
		if !tokenPattern.MatchString(i.Name) {
			return errors.New("HTTP injection name is invalid")
		}
	case "basic":
		if invalidText(i.Username, 500) || !validBasicUsername(i.Username) {
			return errors.New("HTTP Basic username is invalid")
		}
	case "path":
		if i.Marker == "" || len(i.Marker) > 200 || strings.ContainsAny(i.Marker, "\r\n\x00/") {
			return errors.New("HTTP path injection marker is invalid")
		}
	case "json-pointer":
		if !strings.HasPrefix(i.Pointer, "/") || invalidText(i.Pointer, 1000) {
			return errors.New("HTTP JSON pointer is invalid")
		}
	default:
		return errors.New("HTTP injection type is invalid")
	}
	return nil
}

func (l UseLimits) Validate() error {
	if l.MaxConcurrentRequests < 1 || l.MaxConcurrentRequests > MaxConcurrentRequests {
		return errors.New("vault use concurrency limit is invalid")
	}
	if l.MaxRequests > MaxRequests {
		return errors.New("vault use request limit is invalid")
	}
	if l.RequestsPerMinute > MaxRequestsPerMinute {
		return errors.New("vault use rate limit is invalid")
	}
	return nil
}

func (r BrokerSessionRegistration) Validate(now time.Time) error {
	if r.RuntimeUID == 0 {
		return errors.New("vault use session cannot be bound to root")
	}
	for value, label := range map[string]string{
		r.Session.ID: "session ID", r.Session.BindingID: "session binding ID",
		r.Session.ItemID: "session item ID", r.Session.PrincipalID: "session principal",
		r.Session.Consumer: "session consumer", r.Session.Purpose: "session purpose",
		r.Binding.ID: "binding ID", r.Binding.ItemID: "binding item ID",
		r.Binding.PrincipalType: "binding principal type", r.Binding.Consumer: "binding consumer",
		r.Binding.Purpose: "binding purpose",
	} {
		if invalidRequiredText(value, 500) {
			return fmt.Errorf("vault use %s is invalid", label)
		}
	}
	if r.Session.RuntimeIdentity != "uid:"+strconv.FormatUint(uint64(r.RuntimeUID), 10) {
		return errors.New("vault use session runtime identity does not match its UID")
	}
	if r.Session.BindingID != r.Binding.ID || r.Session.ItemID != r.Binding.ItemID {
		return errors.New("vault use session does not match its binding")
	}
	if r.Session.BindingRevision != r.Binding.Revision || r.Session.PolicyEpoch < r.Binding.PolicyEpoch {
		return errors.New("vault use session policy metadata is stale")
	}
	if r.Session.ItemVersion < r.Binding.CreatedItemVersion {
		return errors.New("vault use session item version is stale")
	}
	if r.Binding.PrincipalID != "" && r.Binding.PrincipalID != r.Session.PrincipalID {
		return errors.New("vault use session principal does not match its binding")
	}
	if r.Binding.ProjectID != "" && r.Binding.ProjectID != r.Session.ProjectID {
		return errors.New("vault use session project does not match its binding")
	}
	if r.Binding.Consumer != r.Session.Consumer || r.Binding.Purpose != r.Session.Purpose {
		return errors.New("vault use session purpose does not match its binding")
	}
	if r.Session.ItemVersion == 0 || r.Session.PolicyEpoch == 0 || r.Session.BindingRevision == 0 ||
		r.Binding.CreatedItemVersion == 0 || r.Binding.PolicyEpoch == 0 || r.Binding.Revision == 0 {
		return errors.New("vault use session version metadata is invalid")
	}
	if r.Binding.IdleTimeoutMs < 1 || r.Binding.IdleTimeoutMs > MaxIdleTimeoutMilliseconds ||
		r.Binding.AbsoluteTimeoutMs < 1 || r.Binding.AbsoluteTimeoutMs > MaxTotalTimeoutMilliseconds ||
		r.Binding.IdleTimeoutMs > r.Binding.AbsoluteTimeoutMs {
		return errors.New("vault use session timeout metadata is invalid")
	}
	nowMs := now.UnixMilli()
	const maximumClockSkewMs = int64(30_000)
	if r.Binding.CreatedAt < 1 || r.Binding.CreatedAt > r.Session.CreatedAt ||
		r.Session.CreatedAt < 1 || r.Session.CreatedAt > nowMs+maximumClockSkewMs ||
		r.Session.LastUsedAt < r.Session.CreatedAt || r.Session.LastUsedAt > nowMs+maximumClockSkewMs ||
		r.Session.IdleExpiresAt <= nowMs || r.Session.ExpiresAt <= nowMs ||
		r.Session.IdleExpiresAt > r.Session.ExpiresAt {
		return errors.New("vault use session lifetime is invalid")
	}
	if r.Session.ExpiresAt <= r.Session.CreatedAt ||
		r.Session.ExpiresAt-r.Session.CreatedAt > r.Binding.AbsoluteTimeoutMs ||
		r.Session.IdleExpiresAt <= r.Session.LastUsedAt ||
		r.Session.IdleExpiresAt-r.Session.LastUsedAt > r.Binding.IdleTimeoutMs {
		return errors.New("vault use session lifetime exceeds its binding")
	}
	if r.Binding.RevokedAt != nil {
		return errors.New("vault use binding is revoked")
	}
	if r.Binding.ExpiresAt != nil && *r.Binding.ExpiresAt <= nowMs {
		return errors.New("vault use binding is expired")
	}
	if r.Binding.ExpiresAt != nil && r.Session.ExpiresAt > *r.Binding.ExpiresAt {
		return errors.New("vault use session outlives its binding")
	}
	if r.Binding.Policy.Protocol == SSHProtocol {
		if r.Binding.SSH == nil {
			return errors.New("vault SSH signing policy is missing")
		}
		if err := r.Binding.SSH.Validate(); err != nil {
			return err
		}
	} else if r.Binding.Policy.Protocol == CommandProtocol {
		if r.Binding.SSH != nil {
			return errors.New("command vault use binding cannot include SSH policy")
		}
		if err := r.Binding.Policy.ValidateCommand(); err != nil {
			return err
		}
	} else {
		if r.Binding.SSH != nil {
			return errors.New("HTTP vault use binding cannot include SSH policy")
		}
		if err := r.Binding.Policy.Validate(); err != nil {
			return err
		}
	}
	return r.Binding.Limits.Validate()
}

func CloneBrokerRegistration(value BrokerSessionRegistration) BrokerSessionRegistration {
	cloned := value
	cloned.Binding.Policy.Methods = append([]string(nil), value.Binding.Policy.Methods...)
	cloned.Binding.Policy.PathPrefixes = append([]string(nil), value.Binding.Policy.PathPrefixes...)
	cloned.Binding.Policy.EnvAliases = append([]string(nil), value.Binding.Policy.EnvAliases...)
	if len(value.Binding.Policy.PublicTargets) > 0 {
		targets := make([]HTTPPublicTarget, len(value.Binding.Policy.PublicTargets))
		for index, target := range value.Binding.Policy.PublicTargets {
			target.Methods = append([]string(nil), target.Methods...)
			target.PathPrefixes = append([]string(nil), target.PathPrefixes...)
			targets[index] = target
		}
		cloned.Binding.Policy.PublicTargets = targets
	}
	if len(value.Binding.Policy.TokenFreeLinks) > 0 {
		rules := make([]HTTPTokenFreeLinkRule, len(value.Binding.Policy.TokenFreeLinks))
		for index, rule := range value.Binding.Policy.TokenFreeLinks {
			rule.Keys = append([]string(nil), rule.Keys...)
			rules[index] = rule
		}
		cloned.Binding.Policy.TokenFreeLinks = rules
	}
	if value.Binding.SSH != nil {
		ssh := *value.Binding.SSH
		cloned.Binding.SSH = &ssh
	}
	if value.Binding.ExpiresAt != nil {
		copyValue := *value.Binding.ExpiresAt
		cloned.Binding.ExpiresAt = &copyValue
	}
	if value.Binding.RevokedAt != nil {
		copyValue := *value.Binding.RevokedAt
		cloned.Binding.RevokedAt = &copyValue
	}
	return cloned
}

func validateHost(host string) error {
	if host == "" || host != strings.ToLower(host) || strings.HasSuffix(host, ".") ||
		strings.ContainsAny(host, "\r\n\t /\\@[]") {
		return errors.New("HTTP policy host is invalid")
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return nil
	}
	if len(host) > 253 {
		return errors.New("HTTP policy host is invalid")
	}
	for _, label := range strings.Split(host, ".") {
		if len(label) == 0 || len(label) > 63 || label[0] == '-' || label[len(label)-1] == '-' {
			return errors.New("HTTP policy host is invalid")
		}
		for _, character := range label {
			if (character < 'a' || character > 'z') && (character < '0' || character > '9') && character != '-' {
				return errors.New("HTTP policy host is invalid")
			}
		}
	}
	return nil
}

func validatePath(value string) error {
	if value == "" || value[0] != '/' || len(value) > 2048 || strings.ContainsAny(value, "\r\n\x00\\") {
		return errors.New("path is invalid")
	}
	for _, segment := range strings.Split(value, "/") {
		if segment == "." || segment == ".." {
			return errors.New("path is invalid")
		}
	}
	return nil
}

func invalidRequiredText(value string, maximum int) bool {
	return value == "" || invalidText(value, maximum)
}

func invalidText(value string, maximum int) bool {
	return len(value) > maximum || strings.ContainsAny(value, "\r\n\x00")
}

func isEnvironmentName(value string) bool {
	for index, character := range value {
		if (character >= 'A' && character <= 'Z') || (character >= 'a' && character <= 'z') ||
			character == '_' || (index > 0 && character >= '0' && character <= '9') {
			continue
		}
		return false
	}
	return true
}

func forbiddenInjectionHeader(value string) bool {
	switch strings.ToLower(value) {
	case "connection", "content-length", "expect", "host", "keep-alive",
		"proxy-authenticate", "proxy-authorization", "proxy-connection", "te",
		"trailer", "transfer-encoding", "upgrade":
		return true
	default:
		return false
	}
}

func validBasicUsername(value string) bool {
	if !utf8.ValidString(value) || strings.ContainsRune(value, ':') {
		return false
	}
	for _, character := range []byte(value) {
		if character < 0x20 || character == 0x7f {
			return false
		}
	}
	return true
}
