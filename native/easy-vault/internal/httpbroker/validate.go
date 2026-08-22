package httpbroker

import (
	"context"
	"io"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
)

const (
	maxRequestHeaders     = 128
	maxRequestHeaderBytes = 32 * 1024
	maxURLBytes           = 8192
	maxResolvedAddresses  = 64
	defaultTimeout        = 30_000
	maximumTimeout        = 120_000
)

var (
	cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")

	alwaysDeniedPrefixes = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),
		netip.MustParsePrefix("192.0.0.0/24"),
		netip.MustParsePrefix("192.0.2.0/24"),
		netip.MustParsePrefix("192.88.99.0/24"),
		netip.MustParsePrefix("198.18.0.0/15"),
		netip.MustParsePrefix("198.51.100.0/24"),
		netip.MustParsePrefix("203.0.113.0/24"),
		netip.MustParsePrefix("240.0.0.0/4"),
		netip.MustParsePrefix("100::/64"),
		netip.MustParsePrefix("2001:db8::/32"),
	}

	alwaysDeniedAddresses = map[netip.Addr]struct{}{
		netip.MustParseAddr("169.254.169.254"): {},
		netip.MustParseAddr("fd00:ec2::254"):   {},
	}
)

type Request struct {
	Method  string
	URL     string
	Headers []contract.Header
	// Body is the whole request body, for callers that have it: the structured
	// lane, the public discovery lane and any injection that must rewrite the
	// body (json-pointer). Leave nil to stream instead.
	Body []byte
	// BodyStream, when set, is forwarded to the upstream without ever being
	// held whole (#578). BodyLength is the declared Content-Length, or -1 when
	// unknown, in which case the upstream request is sent chunked. The caller
	// is responsible for bounding the stream; the broker enforces the policy
	// cap on the declared length here and on the running count in perform.
	BodyStream io.Reader
	BodyLength int64
	TimeoutMs  int64
}

// streamed reports whether the request body is forwarded as a stream.
func (r Request) streamed() bool { return r.BodyStream != nil }

type validatedRequest struct {
	method  string
	target  *url.URL
	headers []contract.Header
	timeout int64
}

func ValidateRequest(policy contract.HTTPPolicy, request Request, bodyBytes int64) error {
	_, err := validateRequest(policy, request, bodyBytes)
	return err
}

func validateRequest(policy contract.HTTPPolicy, request Request, bodyBytes int64) (validatedRequest, error) {
	if err := policy.Validate(); err != nil {
		return validatedRequest{}, safeError("policy_invalid", "the vault use policy is invalid")
	}
	method := strings.ToUpper(request.Method)
	if method == "" || method != request.Method || !contains(policy.Methods, method) {
		return validatedRequest{}, safeError("method_denied", "the HTTP method is not allowed")
	}
	target, err := validateURL(policy, request.URL)
	if err != nil {
		return validatedRequest{}, err
	}
	if request.streamed() {
		// A declared length over the cap is refused before a byte is forwarded.
		// An unknown length (-1, chunked) is admitted and bounded as it flows.
		if bodyBytes > policy.MaxRequestBytes {
			return validatedRequest{}, safeError("request_too_large", "the HTTP request body exceeds its limit")
		}
	} else {
		if bodyBytes < 0 || bodyBytes > policy.MaxRequestBytes {
			return validatedRequest{}, safeError("request_too_large", "the HTTP request body exceeds its limit")
		}
		if int64(len(request.Body)) != bodyBytes {
			return validatedRequest{}, safeError("request_invalid", "the HTTP request body length is invalid")
		}
	}
	if err := validateHeaders(policy, request.Headers, target); err != nil {
		return validatedRequest{}, err
	}
	timeout := request.TimeoutMs
	if timeout == 0 {
		timeout = defaultTimeout
	}
	if timeout < 1 || timeout > maximumTimeout {
		return validatedRequest{}, safeError("timeout_invalid", "the HTTP request timeout is invalid")
	}
	return validatedRequest{
		method:  method,
		target:  target,
		headers: append([]contract.Header(nil), request.Headers...),
		timeout: timeout,
	}, nil
}

func validateURL(policy contract.HTTPPolicy, raw string) (*url.URL, error) {
	if len(raw) == 0 || len(raw) > maxURLBytes || strings.ContainsAny(raw, "\r\n\x00") {
		return nil, safeError("url_invalid", "the HTTP URL is invalid")
	}
	target, err := url.ParseRequestURI(raw)
	if err != nil || !target.IsAbs() || target.Opaque != "" || target.User != nil || target.Fragment != "" {
		return nil, safeError("url_invalid", "the HTTP URL is invalid")
	}
	if strings.ToLower(target.Scheme) != policy.Scheme || target.Scheme != strings.ToLower(target.Scheme) {
		return nil, safeError("destination_denied", "the HTTP destination is not allowed")
	}
	host := strings.ToLower(strings.TrimSuffix(target.Hostname(), "."))
	if host != policy.Host {
		return nil, safeError("destination_denied", "the HTTP destination is not allowed")
	}
	port := target.Port()
	if port == "" {
		if target.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	parsedPort, err := strconv.ParseUint(port, 10, 16)
	if err != nil || parsedPort == 0 || uint16(parsedPort) != policy.Port {
		return nil, safeError("destination_denied", "the HTTP destination is not allowed")
	}
	path, err := canonicalRequestPath(target)
	if err != nil {
		return nil, safeError("url_invalid", "the HTTP URL path is invalid")
	}
	allowed := false
	for _, prefix := range policy.PathPrefixes {
		if strings.HasPrefix(path, prefix) {
			allowed = true
			break
		}
	}
	if !allowed {
		return nil, safeError("path_denied", "the HTTP URL path is not allowed")
	}
	if _, err := url.ParseQuery(target.RawQuery); err != nil {
		return nil, safeError("url_invalid", "the HTTP URL query is invalid")
	}
	return target, nil
}

func canonicalRequestPath(target *url.URL) (string, error) {
	escaped := strings.ToLower(target.EscapedPath())
	if strings.Contains(escaped, "%2f") || strings.Contains(escaped, "%5c") || strings.Contains(escaped, "%00") {
		return "", net.InvalidAddrError("encoded path separator")
	}
	path := target.Path
	if path == "" {
		path = "/"
	}
	if !utf8.ValidString(path) || strings.ContainsAny(path, "\r\n\x00\\") {
		return "", net.InvalidAddrError("invalid path")
	}
	for _, segment := range strings.Split(path, "/") {
		if segment == "." || segment == ".." {
			return "", net.InvalidAddrError("dot path segment")
		}
	}
	return path, nil
}

var forbiddenRequestHeaders = map[string]struct{}{
	"connection": {}, "content-length": {}, "expect": {}, "host": {},
	"keep-alive": {}, "proxy-authenticate": {}, "proxy-authorization": {},
	"proxy-connection": {}, "te": {}, "trailer": {}, "transfer-encoding": {},
	"upgrade": {},
}

func validateHeaders(policy contract.HTTPPolicy, headers []contract.Header, target *url.URL) error {
	if len(headers) > maxRequestHeaders {
		return safeError("headers_invalid", "the HTTP request has too many headers")
	}
	injectionHeader := ""
	switch policy.Injection.Type {
	case "bearer":
		injectionHeader = policy.Injection.Header
		if injectionHeader == "" {
			injectionHeader = "Authorization"
		}
	case "basic":
		injectionHeader = "Authorization"
	case "header":
		injectionHeader = policy.Injection.Name
	}
	total := 0
	for _, header := range headers {
		name := strings.ToLower(header.Name)
		if !validToken(header.Name) || !validHeaderValue(header.Value) {
			return safeError("headers_invalid", "the HTTP request contains an invalid header")
		}
		if _, forbidden := forbiddenRequestHeaders[name]; forbidden ||
			(injectionHeader != "" && strings.EqualFold(header.Name, injectionHeader)) {
			return safeError("headers_denied", "the HTTP request contains a broker-owned header")
		}
		total += len(header.Name) + len(header.Value)
		if total > maxRequestHeaderBytes {
			return safeError("headers_invalid", "the HTTP request headers exceed their limit")
		}
	}
	switch policy.Injection.Type {
	case "query":
		values, _ := url.ParseQuery(target.RawQuery)
		if _, exists := values[policy.Injection.Name]; exists {
			return safeError("injection_conflict", "the HTTP request already contains the injection field")
		}
	case "path":
		if strings.Count(target.Path, policy.Injection.Marker) != 1 {
			return safeError("injection_conflict", "the HTTP request must contain one path marker")
		}
	}
	return nil
}

func validToken(value string) bool {
	if value == "" {
		return false
	}
	for _, character := range value {
		if (character >= 'a' && character <= 'z') || (character >= 'A' && character <= 'Z') ||
			(character >= '0' && character <= '9') || strings.ContainsRune("!#$%&'*+-.^_`|~", character) {
			continue
		}
		return false
	}
	return true
}

func validHeaderValue(value string) bool {
	for _, character := range []byte(value) {
		if character < 0x20 || character == 0x7f {
			return false
		}
	}
	return true
}

func contains(values []string, expected string) bool {
	for _, value := range values {
		if value == expected {
			return true
		}
	}
	return false
}

type Resolver interface {
	LookupIPAddr(context.Context, string) ([]net.IPAddr, error)
}

func resolveDestination(ctx context.Context, resolver Resolver, policy contract.HTTPPolicy) ([]netip.Addr, error) {
	if literal, err := netip.ParseAddr(policy.Host); err == nil {
		literal = literal.Unmap()
		if addressDenied(literal, policy.AllowPrivateNetwork) {
			return nil, safeError("ssrf_denied", "the HTTP destination address is not allowed")
		}
		return []netip.Addr{literal}, nil
	}
	addresses, err := resolver.LookupIPAddr(ctx, policy.Host)
	if err != nil || len(addresses) == 0 || len(addresses) > maxResolvedAddresses {
		return nil, safeError("dns_failed", "the HTTP destination could not be resolved")
	}
	resolved := make([]netip.Addr, 0, len(addresses))
	seen := make(map[netip.Addr]struct{}, len(addresses))
	for _, candidate := range addresses {
		address, ok := netip.AddrFromSlice(candidate.IP)
		if !ok {
			return nil, safeError("dns_failed", "the HTTP destination returned an invalid address")
		}
		address = address.Unmap()
		if addressDenied(address, policy.AllowPrivateNetwork) {
			return nil, safeError("ssrf_denied", "the HTTP destination address is not allowed")
		}
		if _, exists := seen[address]; !exists {
			seen[address] = struct{}{}
			resolved = append(resolved, address)
		}
	}
	return resolved, nil
}

func addressDenied(address netip.Addr, allowPrivate bool) bool {
	if !address.IsValid() {
		return true
	}
	address = address.Unmap()
	if address.IsUnspecified() || address.IsMulticast() ||
		address.IsLinkLocalUnicast() || address.IsLinkLocalMulticast() {
		return true
	}
	if _, denied := alwaysDeniedAddresses[address]; denied {
		return true
	}
	for _, prefix := range alwaysDeniedPrefixes {
		if prefix.Contains(address) {
			return true
		}
	}
	if address.IsPrivate() || address.IsLoopback() || cgnatPrefix.Contains(address) {
		return !allowPrivate
	}
	return !address.IsGlobalUnicast()
}
