package httpbroker

import (
	"bytes"
	"compress/gzip"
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
	"sync"
	"sync/atomic"
	"time"

	"github.com/1p-dev/1p/services/vault/internal/contract"
	"github.com/1p-dev/1p/services/vault/internal/opaque"
)

var errRedirectDenied = errors.New("redirect denied by vault policy")

// errRequestTooLarge is raised by the running count when a streamed body
// grows past the policy cap. The upstream request is aborted when it fires.
var errRequestTooLarge = errors.New("request body exceeds the vault policy limit")

// errRequestStalled is raised when a streamed body stops making progress for
// longer than the idle bound. The upstream request is aborted when it fires.
var errRequestStalled = errors.New("request body stalled")

// streamClocks are the two bounded clocks of a streamed request (#578).
//
// A buffered body fits the cap in memory and is short by construction, so one
// wall-clock deadline covers its whole exchange. A streamed body is on the
// client's uplink, and a wall clock over the upload would turn the raised cap
// into a bandwidth requirement (256 MiB in 30 s is 72 Mbit/s). The old code
// never had that clock over the upload either: it read the body whole BEFORE
// the deadline started. So the upload is bounded by PROGRESS instead:
//
//  1. idle: every read of the body that returns bytes re-arms a timer of the
//     request's timeout; if it fires, the body has stalled, the request
//     context is cancelled (which aborts the upstream) and the caller answers
//     request_stalled. A trickling client cannot hold the binding's slot for
//     ever: it must deliver at least one byte per timeout.
//  2. response: once the last body byte has been handed to the transport, or
//     the upstream answered early, the same timeout is armed once as a wall
//     clock over what is left: first-byte wait and the response read. The
//     transport's ResponseHeaderTimeout bounds the first-byte wait as well.
//
// Dial and TLS handshake keep their own bounds (the dialer's 10 s and
// TLSHandshakeTimeout), and destination resolution is bounded separately by
// the caller, so no phase of a streamed request is unbounded.
type streamClocks struct {
	timeout  time.Duration
	cancel   context.CancelFunc
	idle     *time.Timer
	stalled  atomic.Bool
	armOnce  sync.Once
	response *time.Timer
	mu       sync.Mutex
	done     bool
}

func newStreamClocks(timeout time.Duration, cancel context.CancelFunc) *streamClocks {
	c := &streamClocks{timeout: timeout, cancel: cancel}
	c.idle = time.AfterFunc(timeout, func() {
		c.stalled.Store(true)
		c.cancel()
	})
	return c
}

// progress re-arms the idle clock; called on every body read that returned bytes.
func (c *streamClocks) progress() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.done {
		c.idle.Reset(c.timeout)
	}
}

// bodyDone stops the idle clock and starts the response clock. Idempotent;
// called when the body reaches EOF or errors, and again after client.Do
// returns, so an early upstream answer is covered too.
func (c *streamClocks) bodyDone() {
	c.mu.Lock()
	c.done = true
	c.idle.Stop()
	c.mu.Unlock()
	c.armOnce.Do(func() { c.response = time.AfterFunc(c.timeout, c.cancel) })
}

func (c *streamClocks) stop() {
	c.bodyDone()
	if c.response != nil {
		c.response.Stop()
	}
}

// cappedReader bounds a streamed body by a running count (#578) and keeps the
// read UNBLOCKABLE. Go's transport, when a request is cancelled, waits for its
// write goroutine to finish, and that goroutine is inside this Read; a client
// that has stopped sending would otherwise pin the request (and the binding's
// only slot) until its socket happened to die. So the blocking read runs in a
// pump goroutine that owns its buffers, and Read selects between the next
// chunk and the context. The pump ends when the client body ends or the
// context is cancelled; a pump blocked in the client's read ends when the
// proxy closes that connection after the request.
type bodyChunk struct {
	data []byte
	err  error
}

type cappedReader struct {
	reader  io.Reader
	limit   int64
	count   int64
	clocks  *streamClocks
	ctx     context.Context
	chunks  chan bodyChunk
	pending []byte
	final   error
}

const bodyChunkSize = 64 * 1024

func (c *cappedReader) pump() {
	defer close(c.chunks)
	for {
		buf := make([]byte, bodyChunkSize)
		n, err := c.reader.Read(buf)
		select {
		case c.chunks <- bodyChunk{data: buf[:n], err: err}:
		case <-c.ctx.Done():
			return
		}
		if err != nil {
			return
		}
	}
}

func (c *cappedReader) Read(buf []byte) (int, error) {
	if c.chunks == nil {
		c.chunks = make(chan bodyChunk, 1)
		go c.pump()
	}
	for len(c.pending) == 0 {
		if c.final != nil {
			c.clocks.bodyDone()
			return 0, c.final
		}
		select {
		case chunk, ok := <-c.chunks:
			if !ok {
				// The pump left without a final chunk: only the context can
				// do that.
				c.final = c.ctx.Err()
				if c.final == nil {
					c.final = io.ErrUnexpectedEOF
				}
				continue
			}
			c.pending = chunk.data
			c.final = chunk.err
		case <-c.ctx.Done():
			c.clocks.bodyDone()
			if c.clocks.stalled.Load() {
				return 0, errRequestStalled
			}
			return 0, c.ctx.Err()
		}
	}
	n := copy(buf, c.pending)
	c.pending = c.pending[n:]
	c.count += int64(n)
	c.clocks.progress()
	if c.count > c.limit {
		c.clocks.bodyDone()
		return n, errRequestTooLarge
	}
	return n, nil
}

// requestContext bounds a request by its shape: one wall-clock deadline for a
// buffered body, a cancellable context driven by streamClocks for a streamed
// one. Destination resolution is bounded separately by the caller.
func requestContext(ctx context.Context, request Request, timeout time.Duration) (context.Context, context.CancelFunc) {
	if request.streamed() {
		return context.WithCancel(ctx)
	}
	return context.WithTimeout(ctx, timeout)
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
	timeout := time.Duration(validated.timeout) * time.Millisecond
	resolveContext, cancelResolve := context.WithTimeout(ctx, timeout)
	addresses, err := resolveDestination(resolveContext, e.resolver, binding.Policy)
	cancelResolve()
	if err != nil {
		return Response{}, err
	}
	requestContext, cancel := requestContext(ctx, request, timeout)
	defer cancel()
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
	timeout := time.Duration(validated.timeout) * time.Millisecond
	resolveContext, cancelResolve := context.WithTimeout(ctx, timeout)
	addresses, err := resolveDestination(resolveContext, e.resolver, public.Policy)
	cancelResolve()
	if err != nil {
		return Response{}, err
	}
	requestContext, cancel := requestContext(ctx, request, timeout)
	defer cancel()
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
	if len(binding.Policy.TokenFreeLinks) > 0 {
		// Request uncompressed responses when link-stripping rules exist on the
		// policy (including after any allowed same-origin redirect) so upstream
		// JSON can be inspected without relying on transparent decompression.
		headers.Set("Accept-Encoding", "identity")
	}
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
	var clocks *streamClocks
	timeout := time.Duration(validated.timeout) * time.Millisecond
	if request.streamed() {
		// Stream with a running count (#578). A whole-body buffer capped this
		// lane at 16 MiB and rejected a customer's Drive uploads; the body now
		// passes through without ever being held whole. The upload is bounded
		// by progress, not by a wall clock: see streamClocks.
		var cancel context.CancelFunc
		requestContext, cancel = context.WithCancel(requestContext)
		defer cancel()
		clocks = newStreamClocks(timeout, cancel)
		defer clocks.stop()
		upstreamBody = &cappedReader{reader: request.BodyStream, limit: binding.Policy.MaxRequestBytes, clocks: clocks, ctx: requestContext}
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

	transport := e.transport(binding, addresses, timeout)
	defer transport.CloseIdleConnections()
	clientTimeout := timeout
	if clocks != nil {
		// The stream clocks own the deadline; a wall clock here would put the
		// upload back on it.
		clientTimeout = 0
	}
	client := &http.Client{
		Transport: transport,
		Timeout:   clientTimeout,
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
	if clocks != nil {
		// Whether the body completed, the upstream answered early, or the
		// request failed, the remainder is on the response clock.
		clocks.bodyDone()
	}
	if err != nil {
		if errors.Is(err, errRedirectDenied) {
			return Response{}, safeError("redirect_denied", "the upstream redirect is not allowed")
		}
		if errors.Is(err, errRequestTooLarge) {
			// The running count tripped mid-stream: the upstream request was
			// aborted by the failed read, so nothing partial was committed.
			return Response{}, safeError("request_too_large", "the HTTP request body exceeds its limit")
		}
		if clocks != nil && clocks.stalled.Load() {
			// The idle clock fired: the client stopped sending. The upstream
			// request was cancelled with the context, so nothing partial was
			// committed.
			return Response{}, safeError("request_stalled", "the HTTP request body stalled")
		}
		return Response{}, safeError("upstream_failed", "the upstream HTTP request failed")
	}
	defer result.Body.Close()
	finalPath := ""
	if result.Request != nil && result.Request.URL != nil {
		finalPath = result.Request.URL.Path
	}
	stripKeys := tokenFreeLinkKeys(binding.Policy.TokenFreeLinks, validated.target.Path, finalPath)
	return readResponseForRequest(result, binding.Policy, secretBytes, stripKeys)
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
	return readResponseForRequest(result, policy, secret, nil)
}

func readResponseForRequest(result *http.Response, policy contract.HTTPPolicy, secret []byte, stripKeys []string) (Response, error) {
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
	applyLinkStrip := len(stripKeys) > 0 && shouldStripTokenFreeLinks(result.Header.Get("Content-Type"))
	if applyLinkStrip {
		encoding := strings.ToLower(strings.TrimSpace(result.Header.Get("Content-Encoding")))
		switch encoding {
		case "", "identity":
		case "gzip":
			decoded, decodeErr := gunzipBounded(body, policy.MaxResponseBytes)
			clear(body)
			if decodeErr != nil {
				return Response{}, decodeErr
			}
			body = decoded
			response.Headers = withoutHeader(response.Headers, "Content-Encoding")
		default:
			clear(body)
			return Response{}, safeError("upstream_failed", "the upstream HTTP response encoding cannot be inspected")
		}
	}
	redacted, err := redactExact(body, secret, policy.MaxResponseBytes)
	clear(body)
	if err != nil {
		return Response{}, err
	}
	if applyLinkStrip {
		stripped, stripErr := withoutTokenFreeLinks(redacted, stripKeys, policy.MaxResponseBytes)
		if stripErr != nil {
			clear(redacted)
			return Response{}, stripErr
		}
		if len(redacted) > 0 && (len(stripped) == 0 || &stripped[0] != &redacted[0]) {
			clear(redacted)
		}
		redacted = stripped
	}
	response.Body = redacted
	return response, nil
}

func gunzipBounded(compressed []byte, maximum int64) ([]byte, error) {
	reader, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		return nil, safeError("upstream_failed", "the upstream HTTP response could not be decoded")
	}
	defer reader.Close()
	decoded, err := io.ReadAll(io.LimitReader(reader, maximum+1))
	if err != nil {
		clear(decoded)
		return nil, safeError("upstream_failed", "the upstream HTTP response could not be decoded")
	}
	if int64(len(decoded)) > maximum {
		clear(decoded)
		return nil, safeError("response_too_large", "the upstream HTTP response exceeds its limit")
	}
	return decoded, nil
}

func withoutHeader(headers []contract.Header, target string) []contract.Header {
	kept := make([]contract.Header, 0, len(headers))
	for _, header := range headers {
		if strings.EqualFold(header.Name, target) {
			continue
		}
		kept = append(kept, header)
	}
	return kept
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
