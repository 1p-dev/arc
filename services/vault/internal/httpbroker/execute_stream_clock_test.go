package httpbroker

import (
	"context"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
)

// #578 follow-up. A streamed body is bounded by progress (an idle clock on the
// body, then the request timeout as a wall clock over first byte and response),
// never by a wall clock over the upload. These run at the executor, where
// TimeoutMs is a parameter, so the clocks are exercised in milliseconds; the
// compatibility proxy passes the same code defaultTimeout.

type clockUpstream struct {
	server    *httptest.Server
	binding   contract.UseBinding
	base      string
	executor  *Executor
	received  atomic.Int64
	completed atomic.Bool
	readErr   atomic.Bool
}

// startClockUpstream is the executor-level harness: a TLS upstream whose
// certificate the executor trusts, pinned to 127.0.0.1, with a policy that
// allows POST and a large cap. beforeAnswer runs after the body is drained and
// before the 200 is written, so a test can delay the first byte.
func startClockUpstream(t *testing.T, beforeAnswer func()) *clockUpstream {
	t.Helper()
	u := &clockUpstream{}
	u.server = httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		buf := make([]byte, 64*1024)
		for {
			n, err := request.Body.Read(buf)
			u.received.Add(int64(n))
			if err == io.EOF {
				u.completed.Store(true)
				break
			}
			if err != nil {
				u.readErr.Store(true)
				return
			}
		}
		if beforeAnswer != nil {
			beforeAnswer()
		}
		writer.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(writer, "stored")
	}))
	t.Cleanup(u.server.Close)
	serverURL, _ := url.Parse(u.server.URL)
	port, _ := strconv.ParseUint(serverURL.Port(), 10, 16)
	host := "example.com"
	if names := u.server.Certificate().DNSNames; len(names) > 0 {
		host = strings.ToLower(names[0])
	}
	pool := x509.NewCertPool()
	pool.AddCert(u.server.Certificate())
	policy := httpPolicy()
	policy.Host = host
	policy.Port = uint16(port)
	policy.Methods = []string{"POST"}
	policy.MaxRequestBytes = 64 * 1024 * 1024
	policy.AllowPrivateNetwork = true
	u.binding = contract.UseBinding{Policy: policy, Limits: contract.UseLimits{MaxConcurrentRequests: 1}}
	u.base = "https://" + net.JoinHostPort(host, serverURL.Port())
	resolver := fixedResolver{addresses: []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}}
	u.executor = NewExecutor(Config{Resolver: resolver, RootCAs: pool})
	return u
}

func (u *clockUpstream) post(t *testing.T, body io.Reader, length int64, timeoutMs int64) (Response, error) {
	t.Helper()
	secret := opaque.New([]byte("broker-only-secret"))
	defer secret.Destroy()
	request := Request{Method: "POST", URL: u.base + "/v1/upload", BodyStream: body, BodyLength: length, TimeoutMs: timeoutMs}
	return u.executor.Execute(context.Background(), u.binding, request, secret)
}

// A body that keeps arriving, slowly, for longer than the request timeout
// streams through. Scaled: 12 chunks 100 ms apart against a 300 ms timeout is
// the same property as 60 MB over 40 s against 30 s. Fails on the old code
// with the wall clock over the upload.
func TestStreamedBodyThatProgressesSlowerThanTheTimeoutStreamsThrough(t *testing.T) {
	upstream := startClockUpstream(t, nil)
	reader, writer := io.Pipe()
	const chunks, chunkSize = 12, 64 * 1024
	go func() {
		defer writer.Close()
		chunk := make([]byte, chunkSize)
		for i := 0; i < chunks; i++ {
			time.Sleep(100 * time.Millisecond)
			if _, err := writer.Write(chunk); err != nil {
				return
			}
		}
	}()
	response, err := upstream.post(t, reader, chunks*chunkSize, 300)
	if err != nil {
		t.Fatalf("a progressing upload was cut off: %v", err)
	}
	if response.StatusCode != http.StatusOK || !upstream.completed.Load() || upstream.received.Load() != chunks*chunkSize {
		t.Fatalf("status=%d completed=%v received=%d", response.StatusCode, upstream.completed.Load(), upstream.received.Load())
	}
}

// A body that stops arriving is aborted once the idle clock fires: the caller
// gets request_stalled, the upstream sees the cancel, and it happens in the
// order of one timeout rather than never.
func TestStreamedBodyThatStallsIsAbortedWithStalled(t *testing.T) {
	upstream := startClockUpstream(t, nil)
	reader, writer := io.Pipe()
	go func() {
		_, _ = writer.Write(make([]byte, 64*1024))
		// ... and then nothing; the pipe stays open.
	}()
	t.Cleanup(func() { _ = writer.Close() })
	started := time.Now()
	_, err := upstream.post(t, reader, -1, 300)
	elapsed := time.Since(started)
	if err == nil {
		t.Fatal("a stalled upload completed")
	}
	if code := errorCode(err); code != "request_stalled" {
		t.Fatalf("error code=%q want request_stalled (%v)", code, err)
	}
	t.Logf("stall surfaced after %v: %v", elapsed, err)
	if elapsed > 3*time.Second {
		t.Fatalf("stall took %v to surface", elapsed)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && !upstream.readErr.Load() && !upstream.completed.Load() {
		time.Sleep(20 * time.Millisecond)
	}
	if upstream.completed.Load() || !upstream.readErr.Load() {
		t.Fatalf("upstream completed=%v readErr=%v; the stalled request was not cancelled", upstream.completed.Load(), upstream.readErr.Load())
	}
}

// Once the body is sent, the timeout is a wall clock again: an upstream that
// takes longer than it to produce a first byte fails the request.
func TestStreamedBodyFirstByteTimeoutStillFiresAfterACompleteBody(t *testing.T) {
	upstream := startClockUpstream(t, func() { time.Sleep(1200 * time.Millisecond) })
	body := make([]byte, 256*1024)
	started := time.Now()
	_, err := upstream.post(t, strings.NewReader(string(body)), int64(len(body)), 300)
	elapsed := time.Since(started)
	if err == nil {
		t.Fatal("an upstream that never answered in time was reported as success")
	}
	if code := errorCode(err); code == "request_stalled" {
		t.Fatalf("a complete body was reported as stalled: %v", err)
	}
	if !upstream.completed.Load() {
		t.Fatal("upstream did not receive the whole body before the wait")
	}
	t.Logf("first-byte timeout fired after %v: %v", elapsed, err)
	if elapsed > 3*time.Second {
		t.Fatalf("first-byte timeout took %v to fire", elapsed)
	}
}

// The response clock covers the read after the headers too: an upstream that
// answers promptly and then drips the body past the timeout fails the request
// in the order of one timeout, not when the upstream feels like finishing.
func TestStreamedBodyResponseReadIsOnTheClockAfterTheHeaders(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		_, _ = io.Copy(io.Discard, request.Body)
		writer.Header().Set("Content-Length", "2")
		writer.WriteHeader(http.StatusOK)
		writer.(http.Flusher).Flush()
		time.Sleep(1500 * time.Millisecond)
		_, _ = io.WriteString(writer, "ok")
	}))
	t.Cleanup(server.Close)
	upstream := startClockUpstream(t, nil)
	// Re-point the harness at the dripping server: same host pin, new port and certificate.
	serverURL, _ := url.Parse(server.URL)
	port, _ := strconv.ParseUint(serverURL.Port(), 10, 16)
	upstream.binding.Policy.Port = uint16(port)
	upstream.base = "https://" + net.JoinHostPort(upstream.binding.Policy.Host, serverURL.Port())
	pool := x509.NewCertPool()
	pool.AddCert(server.Certificate())
	upstream.executor = NewExecutor(Config{Resolver: fixedResolver{addresses: []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}}, RootCAs: pool})

	body := make([]byte, 64*1024)
	started := time.Now()
	_, err := upstream.post(t, strings.NewReader(string(body)), int64(len(body)), 300)
	elapsed := time.Since(started)
	if err == nil {
		t.Fatal("a response that dripped past the timeout was reported as success")
	}
	t.Logf("dripping response failed after %v: %v", elapsed, err)
	if elapsed > time.Second {
		t.Fatalf("the dripping response was waited for: %v", elapsed)
	}
}
