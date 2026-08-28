package httpbroker

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
)

// #578. A managed Drive upload of 16 MB returned 413 "request too large" from
// this proxy, because it read the ENTIRE request body into memory before
// forwarding and capped that buffer at 16 MiB. The body now streams to the
// upstream with the credential injected, and MaxRequestBytes is enforced as
// a running count rather than a buffer size. These tests pin the behaviours
// that distinguish a streaming proxy from a buffering one, and the two ways
// the cap can trip.

const streamSecret = "broker-only-secret"

type streamUpstream struct {
	server     *httptest.Server
	received   atomic.Int64
	completed  atomic.Bool
	readErr    atomic.Bool
	bodyDigest atomic.Pointer[[32]byte]
	bearer     atomic.Pointer[string]
}

// newStreamUpstream records how many bytes arrived, whether the body was read
// to a clean EOF, and the digest of what it read -- enough to tell "forwarded
// byte-exact", "aborted mid-stream" and "never reached" apart.
func newStreamUpstream(t *testing.T) *streamUpstream {
	t.Helper()
	u := &streamUpstream{}
	u.server = httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		bearer := request.Header.Get("Authorization")
		u.bearer.Store(&bearer)
		hasher := sha256.New()
		buf := make([]byte, 64*1024)
		for {
			n, err := request.Body.Read(buf)
			if n > 0 {
				u.received.Add(int64(n))
				hasher.Write(buf[:n])
			}
			if err == io.EOF {
				sum := [32]byte(hasher.Sum(nil))
				u.bodyDigest.Store(&sum)
				u.completed.Store(true)
				break
			}
			if err != nil {
				u.readErr.Store(true)
				http.Error(writer, "upstream read aborted", http.StatusBadRequest)
				return
			}
		}
		writer.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(writer, "stored")
	}))
	t.Cleanup(u.server.Close)
	return u
}

func streamPolicy(t *testing.T, upstream *httptest.Server, maxRequestBytes int64, allowRedirects bool) contract.HTTPPolicy {
	t.Helper()
	target, _ := url.Parse(upstream.URL)
	port, _ := strconv.ParseUint(target.Port(), 10, 16)
	return contract.HTTPPolicy{
		Protocol: "http", Transport: "proxy", Scheme: "http", Host: "127.0.0.1", Port: uint16(port),
		Methods: []string{"GET", "POST", "PUT"}, PathPrefixes: []string{"/v1/"},
		Injection: contract.HTTPInjection{Type: "bearer"}, AllowPrivateNetwork: true,
		AllowSameOriginRedirects: allowRedirects,
		MaxRequestBytes:          maxRequestBytes, MaxResponseBytes: 1024 * 1024, ResponseMode: "full",
	}
}

func startStreamProxy(t *testing.T, policy contract.HTTPPolicy) (*CompatibilityProxy, *http.Client) {
	t.Helper()
	now := time.Now()
	ca, err := NewCertificateAuthority(now, now.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	proxy, err := StartCompatibilityProxy(CompatibilityConfig{
		Binding: contract.UseBinding{Policy: policy}, Marker: "easy-vault:session",
		Capability: []byte("0123456789abcdef"), Executor: NewExecutor(Config{}), CA: ca,
		Authorize: func(context.Context) (*opaque.Bytes, error) { return opaque.New([]byte(streamSecret)), nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = proxy.Close() })
	proxyURL, _ := url.Parse(proxy.URL())
	proxyURL.User = url.UserPassword(proxyCredentialUser, "0123456789abcdef")
	// The test client must not follow redirects itself: a 3xx relayed by the
	// proxy would otherwise be re-sent by THIS client, and a replay by the
	// client is not the replay under test.
	return proxy, &http.Client{
		Transport:     &http.Transport{Proxy: http.ProxyURL(proxyURL)},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func randomBody(t *testing.T, size int) []byte {
	t.Helper()
	body := make([]byte, size)
	if _, err := rand.Read(body); err != nil {
		t.Fatal(err)
	}
	return body
}

func postThrough(client *http.Client, target string, body io.Reader, contentLength int64) (*http.Response, error) {
	request, _ := http.NewRequest(http.MethodPost, target+"/v1/upload", body)
	request.ContentLength = contentLength
	request.Header.Set("Authorization", "Bearer easy-vault:session")
	request.Header.Set("Content-Type", "application/octet-stream")
	return client.Do(request)
}

// The customer's case, and the regression pin: a body over the OLD 16 MiB
// buffer reaches the upstream byte-exact with the credential injected.
func TestCompatibilityProxyStreamsABodyLargerThanTheOldBuffer(t *testing.T) {
	upstream := newStreamUpstream(t)
	policy := streamPolicy(t, upstream.server, 64*1024*1024, false)
	_, client := startStreamProxy(t, policy)

	body := randomBody(t, 17*1024*1024)
	want := sha256.Sum256(body)

	response, err := postThrough(client, upstream.server.URL, bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("17 MiB upload status=%d", response.StatusCode)
	}
	if !upstream.completed.Load() || upstream.received.Load() != int64(len(body)) {
		t.Fatalf("upstream received %d of %d bytes, completed=%v", upstream.received.Load(), len(body), upstream.completed.Load())
	}
	if got := upstream.bodyDigest.Load(); got == nil || *got != want {
		t.Fatal("upstream body is not byte-exact")
	}
	if bearer := upstream.bearer.Load(); bearer == nil || *bearer != "Bearer "+streamSecret {
		t.Fatalf("credential not injected on a streamed request: %v", bearer)
	}
}

// Trip case 1: a declared length over the cap is refused BEFORE any byte is
// forwarded -- exactly what the buffering proxy did, kept.
func TestCompatibilityProxyRefusesADeclaredOversizeBodyBeforeForwarding(t *testing.T) {
	upstream := newStreamUpstream(t)
	policy := streamPolicy(t, upstream.server, 1024*1024, false)
	_, client := startStreamProxy(t, policy)

	body := randomBody(t, 1024*1024+1)
	response, err := postThrough(client, upstream.server.URL, bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatal(err)
	}
	text, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusRequestEntityTooLarge || !bytes.Contains(text, []byte("request too large")) {
		t.Fatalf("declared oversize: status=%d body=%q", response.StatusCode, text)
	}
	if upstream.received.Load() != 0 {
		t.Fatalf("upstream received %d bytes of a request that was refused on its declared length", upstream.received.Load())
	}
}

// Trip case 2: an undeclared (chunked) body that grows past the cap mid-stream.
// A 413 after bytes were forwarded is impossible to un-send, so the proxy
// ABORTS the upstream request and answers the client with 413; the upstream
// must see an aborted read, never a clean EOF.
func TestCompatibilityProxyAbortsAChunkedBodyThatGrowsPastTheCap(t *testing.T) {
	upstream := newStreamUpstream(t)
	policy := streamPolicy(t, upstream.server, 1024*1024, false)
	_, client := startStreamProxy(t, policy)

	reader, writer := io.Pipe()
	go func() {
		defer writer.Close()
		chunk := randomBody(t, 256*1024)
		for i := 0; i < 8; i++ { // 2 MiB, twice the cap
			if _, err := writer.Write(chunk); err != nil {
				return
			}
		}
	}()
	// ContentLength -1: Go sends chunked; the proxy cannot know the size up front.
	response, err := postThrough(client, upstream.server.URL, reader, -1)
	if err == nil {
		text, _ := io.ReadAll(response.Body)
		response.Body.Close()
		if response.StatusCode != http.StatusRequestEntityTooLarge || !bytes.Contains(text, []byte("request too large")) {
			t.Fatalf("chunked oversize: status=%d body=%q", response.StatusCode, text)
		}
	}
	// Either the client saw the 413 or its write was cut off; both are the
	// abort. What must NOT have happened is the upstream completing.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && !upstream.readErr.Load() && !upstream.completed.Load() {
		time.Sleep(20 * time.Millisecond)
	}
	if upstream.completed.Load() {
		t.Fatalf("upstream completed a %d-byte body under a %d-byte cap", upstream.received.Load(), policy.MaxRequestBytes)
	}
	if !upstream.readErr.Load() {
		t.Fatal("upstream never saw the abort")
	}
}

// The property that distinguishes streaming from store-and-forward: the
// upstream starts receiving BEFORE the client has finished sending. A
// buffering proxy fails this by construction, because it cannot forward
// anything until the client closes its body.
func TestCompatibilityProxyForwardsBeforeTheClientFinishes(t *testing.T) {
	upstream := newStreamUpstream(t)
	policy := streamPolicy(t, upstream.server, 64*1024*1024, false)
	_, client := startStreamProxy(t, policy)

	reader, writer := io.Pipe()
	done := make(chan error, 1)
	go func() {
		response, err := postThrough(client, upstream.server.URL, reader, -1)
		if response != nil {
			response.Body.Close()
		}
		done <- err
	}()

	first := randomBody(t, 512*1024)
	if _, err := writer.Write(first); err != nil {
		t.Fatal(err)
	}
	// Hold the client's body OPEN and wait for the upstream to report bytes.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && upstream.received.Load() == 0 {
		time.Sleep(20 * time.Millisecond)
	}
	if upstream.received.Load() == 0 {
		writer.Close()
		t.Fatal("upstream received nothing while the client body was still open: the proxy is buffering")
	}
	writer.Close()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// A streamed body cannot be replayed, so a redirect must be refused even when
// the policy would otherwise allow a same-origin hop. The Google policy
// forbids redirects today; this pins the behaviour for a policy that does not.
// A 302 is used deliberately: Go's client would follow it as a body-less GET
// (it refuses a 307/308 on its own when the body cannot be re-read), so only
// the proxy's refusal keeps the redirect target unreached.
func TestCompatibilityProxyRefusesARedirectOnAStreamedBody(t *testing.T) {
	var hits atomic.Int32
	redirecting := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		// Drain before answering. A redirect sent while the body is still in
		// flight can reach the client as a write error instead of a 302, which
		// would make the assertion below pass for the wrong reason.
		_, _ = io.Copy(io.Discard, request.Body)
		if hits.Add(1) == 1 {
			http.Redirect(writer, request, "/v1/elsewhere", http.StatusFound)
			return
		}
		writer.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(redirecting.Close)
	policy := streamPolicy(t, redirecting, 64*1024*1024, true)
	_, client := startStreamProxy(t, policy)

	body := randomBody(t, 256*1024)
	response, err := postThrough(client, redirecting.URL, bytes.NewReader(body), int64(len(body)))
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode == http.StatusOK {
		t.Fatal("a streamed body was replayed across a redirect")
	}
	if hits.Load() != 1 {
		t.Fatalf("redirect target was reached %d times; a streamed body must not be resent", hits.Load()-1)
	}
}
