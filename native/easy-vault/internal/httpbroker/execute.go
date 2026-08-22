package httpbroker

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
)

var errRedirectDenied = errors.New("redirect denied by vault policy")

// errRequestTooLarge is raised by the running count when a streamed body
// grows past the policy cap. The upstream request is aborted when it fires.
var errRequestTooLarge = errors.New("request body exceeds the vault policy limit")

// cappedReader bounds a streamed body by a running count (#578). It never
// holds more than the caller's read buffer, and once the count passes the cap
// it fails the read, which makes Go's transport abort the upstream request.
type cappedReader struct {
	reader io.Reader
	limit  int64
	count  int64
}

func (c *cappedReader) Read(buf []byte) (int, error) {
	n, err := c.reader.Read(buf)
	c.count += int64(n)
	if c.count > c.limit {
		return n, errRequestTooLarge
	}
	return n, err
}

var redactionMarker = []byte("[redacted]")

const maxResponseHeaderOutputBytes = 8 * 1024

type Config struct {
	Resolver Resolver
	RootCAs  *x509.CertPool
	Dialer   *net.Dialer
}

type Executor struct {
	resolver Resolver
	rootCAs  *x509.CertPool
	dialer   *net.Dialer
}

func NewExecutor(config Config) *Executor {
	resolver := config.Resolver
	if resolver == nil {
		resolver = net.DefaultResolver
	}
	dialer := config.Dialer
	if dialer == nil {
		dialer = &net.Dialer{Timeout: 10 * time.Second, KeepAlive: -1}
	}
	return &Executor{resolver: resolver, rootCAs: config.RootCAs, dialer: dialer}
}

type Response struct {
	StatusCode int
	Headers    []contract.Header
	Body       []byte
}

func (e *Executor) Execute(
	ctx context.Context,
	binding contract.UseBinding,
	request Request,
	secret *opaque.Bytes,
) (Response, error) {
	if secret == nil {
		return Response{}, safeError("authorisation_failed", "the gateway did not provide a credential")
	}
	validated, err := validateRequest(binding.Policy, request, declaredLength(request))
	if err != nil {
		return Response{}, err
	}
	requestContext, cancel := context.WithTimeout(ctx, time.Duration(validated.timeout)*time.Millisecond)
	defer cancel()
	addresses, err := resolveDestination(requestContext, e.resolver, binding.Policy)
	if err != nil {
		return Response{}, err
	}
	var response Response
	err = secret.Use(func(secretBytes []byte) error {
		var performError error
		response, performError = e.perform(requestContext, binding, validated, request, addresses, secretBytes)
		return performError
	})
	if err != nil {
		return Response{}, err
	}
	return response, nil
}

// ExecutePublic serves one credential-free request to an allowlisted public
// target of the binding's policy. Nothing is injected, and any credential the
// caller supplied has been stripped before this point; the response is not
// redacted because the broker released no secret for it.
func (e *Executor) ExecutePublic(
	ctx context.Context,
	binding contract.UseBinding,
	target contract.HTTPPublicTarget,
	request Request,
) (Response, error) {
	public := binding
	public.Policy = publicTargetPolicy(binding.Policy, target)
	validated, err := validateRequest(public.Policy, request, declaredLength(request))
	if err != nil {
		return Response{}, err
	}
	requestContext, cancel := context.WithTimeout(ctx, time.Duration(validated.timeout)*time.Millisecond)
	defer cancel()
	addresses, err := resolveDestination(requestContext, e.resolver, public.Policy)
	if err != nil {
		return Response{}, err
	}
	return e.perform(requestContext, public, validated, request, addresses, nil)
}

// declaredLength is what the policy cap is checked against up front: the
// buffer's length for a buffered body, the declared Content-Length (or -1
// for unknown) for a streamed one.
func declaredLength(request Request) int64 {
	if request.streamed() {
		return request.BodyLength
	}
	return int64(len(request.Body))
}

// publicTargetPolicy narrows the binding policy to one public target: same
// byte limits, response mode and private-network stance, read-only methods,
// no redirects. The injection field is a placeholder for validation only; a
// nil secret in perform() means it is never exercised.
func publicTargetPolicy(policy contract.HTTPPolicy, target contract.HTTPPublicTarget) contract.HTTPPolicy {
	return contract.HTTPPolicy{
		Protocol:                 "http",
		Transport:                policy.Transport,
		Scheme:                   "https",
		Host:                     target.Host,
		Port:                     target.Port,
		Methods:                  append([]string(nil), target.Methods...),
		PathPrefixes:             append([]string(nil), target.PathPrefixes...),
		Injection:                contract.HTTPInjection{Type: contract.HTTPInjectionBearer},
		AllowPrivateNetwork:      policy.AllowPrivateNetwork,
		AllowSameOriginRedirects: false,
		MaxRequestBytes:          policy.MaxRequestBytes,
		MaxResponseBytes:         policy.MaxResponseBytes,
		ResponseMode:             policy.ResponseMode,
	}
}

// perform sends one validated request. A nil secret selects the public lane:
// no credential injection and no response redaction.
func (e *Executor) perform(
	requestContext context.Context,
	binding contract.UseBinding,
	validated validatedRequest,
	request Request,
	addresses []netip.Addr,
	secretBytes []byte,
) (Response, error) {
	headers := headersFromContract(validated.headers)
	target := validated.target
	body := request.Body
	if secretBytes != nil {
		// Every injection handled here (bearer, header, basic, query, path)
		// touches the headers or the URL, never the body, so a streamed body
		// is passed as nil and the returned copy is simply empty. The one
		// injection that rewrites the body, json-pointer, is applied by
		// prepareCompatibilityRequest before this point, and that caller
		// keeps buffering for it.
		injectedTarget, injectedBody, err := injectCredential(
			binding.Policy,
			validated.target,
			headers,
			body,
			secretBytes,
		)
		if err != nil {
			return Response{}, err
		}
		defer clear(injectedBody)
		target = injectedTarget
		body = injectedBody
	}

	var upstreamBody io.Reader
	var contentLength int64
	if request.streamed() {
		// Stream with a running count (#578). A whole-body buffer capped this
		// lane at 16 MiB and rejected a customer's Drive uploads; the body now
		// passes through without ever being held whole.
		upstreamBody = &cappedReader{reader: request.BodyStream, limit: binding.Policy.MaxRequestBytes}
		contentLength = request.BodyLength
	} else {
		upstreamBody = bytes.NewReader(body)
		contentLength = int64(len(body))
	}
	upstream, err := http.NewRequestWithContext(requestContext, validated.method, target.String(), upstreamBody)
	if err != nil {
		return Response{}, safeError("request_invalid", "the HTTP request could not be created")
	}
	upstream.Header = headers
	upstream.ContentLength = contentLength

	transport := e.transport(binding, addresses, time.Duration(validated.timeout)*time.Millisecond)
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Transport: transport,
		Timeout:   time.Duration(validated.timeout) * time.Millisecond,
		CheckRedirect: func(next *http.Request, previous []*http.Request) error {
			// A streamed body has already been consumed and cannot be replayed
			// on a redirect, whatever the policy allows. Refuse rather than
			// silently resend nothing (#578).
			if request.streamed() {
				return errRedirectDenied
			}
			if !binding.Policy.AllowSameOriginRedirects || len(previous) >= 10 {
				return errRedirectDenied
			}
			if !contains(binding.Policy.Methods, next.Method) {
				return errRedirectDenied
			}
			if _, err := validateURL(binding.Policy, next.URL.String()); err != nil {
				return errRedirectDenied
			}
			return nil
		},
	}
	result, err := client.Do(upstream)
	if err != nil {
		if errors.Is(err, errRedirectDenied) {
			return Response{}, safeError("redirect_denied", "the upstream redirect is not allowed")
		}
		if errors.Is(err, errRequestTooLarge) {
			// The running count tripped mid-stream: the upstream request was
			// aborted by the failed read, so nothing partial was committed.
			return Response{}, safeError("request_too_large", "the HTTP request body exceeds its limit")
		}
		return Response{}, safeError("upstream_failed", "the upstream HTTP request failed")
	}
	defer result.Body.Close()
	return readResponse(result, binding.Policy, secretBytes)
}

func (e *Executor) transport(binding contract.UseBinding, addresses []netip.Addr, timeout time.Duration) *http.Transport {
	policy := binding.Policy
	return &http.Transport{
		Proxy:                  nil,
		DialContext:            e.pinnedDialContext(policy, addresses),
		ForceAttemptHTTP2:      true,
		DisableCompression:     true,
		DisableKeepAlives:      true,
		MaxConnsPerHost:        int(binding.Limits.MaxConcurrentRequests),
		ResponseHeaderTimeout:  timeout,
		TLSHandshakeTimeout:    minDuration(10*time.Second, timeout),
		ExpectContinueTimeout:  time.Second,
		MaxResponseHeaderBytes: 64 * 1024,
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			ServerName: policy.Host,
			RootCAs:    e.rootCAs,
		},
	}
}

func (e *Executor) pinnedDialContext(policy contract.HTTPPolicy, addresses []netip.Addr) func(context.Context, string, string) (net.Conn, error) {
	expectedPort := strconv.FormatUint(uint64(policy.Port), 10)
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil || strings.ToLower(strings.TrimSuffix(host, ".")) != policy.Host || port != expectedPort {
			return nil, net.InvalidAddrError("transport destination changed")
		}
		var lastError error
		for _, candidate := range addresses {
			if network == "tcp4" && !candidate.Is4() || network == "tcp6" && !candidate.Is6() {
				continue
			}
			connection, err := e.dialer.DialContext(ctx, network, net.JoinHostPort(candidate.String(), expectedPort))
			if err == nil {
				return connection, nil
			}
			lastError = err
		}
		if lastError == nil {
			lastError = net.InvalidAddrError("no pinned address matches the network")
		}
		return nil, lastError
	}
}

func readResponse(result *http.Response, policy contract.HTTPPolicy, secret []byte) (Response, error) {
	response := Response{StatusCode: result.StatusCode}
	if policy.ResponseMode != "none" {
		headers, err := safeResponseHeaders(result.Header, secret)
		if err != nil {
			return Response{}, err
		}
		response.Headers = headers
	}
	if policy.ResponseMode != "full" {
		return response, nil
	}
	if result.ContentLength > policy.MaxResponseBytes {
		return Response{}, safeError("response_too_large", "the upstream HTTP response exceeds its limit")
	}
	limited := io.LimitReader(result.Body, policy.MaxResponseBytes+1)
	body, err := io.ReadAll(limited)
	if err != nil {
		clear(body)
		return Response{}, safeError("upstream_failed", "the upstream HTTP response could not be read")
	}
	if int64(len(body)) > policy.MaxResponseBytes {
		clear(body)
		return Response{}, safeError("response_too_large", "the upstream HTTP response exceeds its limit")
	}
	redacted, err := redactExact(body, secret, policy.MaxResponseBytes)
	clear(body)
	if err != nil {
		return Response{}, err
	}
	response.Body = redacted
	return response, nil
}

func safeResponseHeaders(headers http.Header, secret []byte) ([]contract.Header, error) {
	values := make([]contract.Header, 0, len(headers))
	totalBytes := int64(0)
	for name, entries := range headers {
		if _, forbidden := forbiddenRequestHeaders[strings.ToLower(name)]; forbidden {
			continue
		}
		for _, value := range entries {
			remaining := int64(maxResponseHeaderOutputBytes) - totalBytes - int64(len(name)+4)
			if remaining < 0 || len(values) >= maxRequestHeaders {
				return nil, safeError("response_too_large", "the upstream HTTP response headers exceed their limit")
			}
			redacted, err := redactExact([]byte(value), secret, remaining)
			if err != nil {
				return nil, safeError("response_too_large", "the upstream HTTP response headers exceed their limit")
			}
			values = append(values, contract.Header{Name: name, Value: string(redacted)})
			totalBytes += int64(len(name) + len(redacted) + 4)
			clear(redacted)
		}
	}
	return values, nil
}

func redactExact(value, secret []byte, maximum int64) ([]byte, error) {
	if int64(len(value)) > maximum {
		return nil, safeError("response_too_large", "the upstream HTTP response exceeds its limit")
	}
	if len(secret) == 0 {
		return append([]byte(nil), value...), nil
	}
	occurrences := bytes.Count(value, secret)
	if expansion := len(redactionMarker) - len(secret); expansion > 0 &&
		int64(occurrences) > (maximum-int64(len(value)))/int64(expansion) {
		return nil, safeError("response_too_large", "credential redaction exceeds the HTTP response limit")
	}
	return bytes.ReplaceAll(value, secret, redactionMarker), nil
}

func minDuration(left, right time.Duration) time.Duration {
	if left < right {
		return left
	}
	return right
}
