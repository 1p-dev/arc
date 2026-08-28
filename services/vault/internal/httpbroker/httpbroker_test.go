package httpbroker

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"testing"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
)

type fixedResolver struct {
	addresses []net.IPAddr
	err       error
}

func (resolver fixedResolver) LookupIPAddr(context.Context, string) ([]net.IPAddr, error) {
	return append([]net.IPAddr(nil), resolver.addresses...), resolver.err
}

func httpPolicy() contract.HTTPPolicy {
	return contract.HTTPPolicy{
		Protocol: "http", Transport: "structured", Scheme: "https",
		Host: "api.example.com", Port: 443, Methods: []string{"GET"},
		PathPrefixes: []string{"/v1/"}, Injection: contract.HTTPInjection{Type: "bearer"},
		MaxRequestBytes: 1024, MaxResponseBytes: 4096, ResponseMode: "full",
	}
}

func errorCode(err error) string {
	code, _ := PublicError(err)
	return code
}

func TestHTTPPolicyRejectsDestinationAndInjectionBypasses(t *testing.T) {
	policy := httpPolicy()
	tests := []struct {
		name    string
		request Request
		code    string
	}{
		{name: "wrong host", request: Request{Method: "GET", URL: "https://other.example/v1/items"}, code: "destination_denied"},
		{name: "userinfo", request: Request{Method: "GET", URL: "https://user@api.example.com/v1/items"}, code: "url_invalid"},
		{name: "path", request: Request{Method: "GET", URL: "https://api.example.com/private"}, code: "path_denied"},
		{name: "encoded slash", request: Request{Method: "GET", URL: "https://api.example.com/v1%2fprivate"}, code: "url_invalid"},
		{name: "method", request: Request{Method: "POST", URL: "https://api.example.com/v1/items"}, code: "method_denied"},
		{name: "host header", request: Request{Method: "GET", URL: "https://api.example.com/v1/items", Headers: []contract.Header{{Name: "Host", Value: "other.example"}}}, code: "headers_denied"},
		{name: "auth header", request: Request{Method: "GET", URL: "https://api.example.com/v1/items", Headers: []contract.Header{{Name: "Authorization", Value: "agent-owned"}}}, code: "headers_denied"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := ValidateRequest(policy, test.request, 0)
			if code := errorCode(err); code != test.code {
				t.Fatalf("expected %s, got %s (%v)", test.code, code, err)
			}
		})
	}
}

func TestHTTPPolicyRejectsBrokerOwnedInjectionHeaders(t *testing.T) {
	for _, injection := range []contract.HTTPInjection{
		{Type: "header", Name: "Host"},
		{Type: "header", Name: "Content-Length"},
		{Type: "bearer", Header: "Proxy-Authorization"},
		{Type: "basic", Username: "name:other"},
	} {
		policy := httpPolicy()
		policy.Injection = injection
		err := ValidateRequest(policy, Request{Method: "GET", URL: "https://api.example.com/v1/items"}, 0)
		if code := errorCode(err); code != "policy_invalid" {
			t.Fatalf("unsafe injection policy accepted (%#v): %s (%v)", injection, code, err)
		}
	}
}

func TestSSRFResolutionFailsClosedOnAnyRestrictedAddress(t *testing.T) {
	policy := httpPolicy()
	resolver := fixedResolver{addresses: []net.IPAddr{
		{IP: net.ParseIP("203.0.113.10")},
		{IP: net.ParseIP("169.254.169.254")},
	}}
	if _, err := resolveDestination(context.Background(), resolver, policy); errorCode(err) != "ssrf_denied" {
		t.Fatalf("mixed DNS answer was not rejected: %v", err)
	}

	for _, address := range []string{"127.0.0.1", "10.0.0.1", "100.64.0.1", "169.254.169.254", "::1"} {
		if !addressDenied(netip.MustParseAddr(address), false) {
			t.Fatalf("restricted address allowed: %s", address)
		}
	}
	if addressDenied(netip.MustParseAddr("8.8.8.8"), false) {
		t.Fatal("public address was denied")
	}
	if addressDenied(netip.MustParseAddr("10.0.0.1"), true) {
		t.Fatal("explicit private-network binding was ignored")
	}
	for _, address := range []string{"169.254.169.254", "fd00:ec2::254", "192.0.2.1", "2001:db8::1"} {
		if !addressDenied(netip.MustParseAddr(address), true) {
			t.Fatalf("special-use address allowed by private-network exception: %s", address)
		}
	}
}

func TestBasicInjectionIncludesEmptyUsernameSeparator(t *testing.T) {
	policy := httpPolicy()
	policy.Injection = contract.HTTPInjection{Type: "basic"}
	target, _ := url.Parse("https://api.example.com/v1/items")
	headers := make(http.Header)
	_, body, err := injectCredential(policy, target, headers, nil, []byte("password"))
	if err != nil {
		t.Fatal(err)
	}
	defer clear(body)
	want := "Basic " + base64.StdEncoding.EncodeToString([]byte(":password"))
	if got := headers.Get("Authorization"); got != want {
		t.Fatalf("unexpected Basic value: %q", got)
	}
}

func TestInjectionCannotExpandRequestBeyondLimits(t *testing.T) {
	policy := httpPolicy()
	policy.Injection = contract.HTTPInjection{Type: "header", Name: "X-API-Key"}
	target, _ := url.Parse("https://api.example.com/v1/items")
	if _, _, err := injectCredential(policy, target, make(http.Header), nil, bytes.Repeat([]byte{'x'}, maxRequestHeaderBytes)); errorCode(err) != "request_too_large" {
		t.Fatalf("oversized injected header accepted: %v", err)
	}
}

func TestPathInjectionRejectsTraversalShapedSecrets(t *testing.T) {
	policy := httpPolicy()
	policy.Injection = contract.HTTPInjection{Type: "path", Marker: "{credential}"}
	target, _ := url.Parse("https://api.example.com/v1/{credential}/items")
	for _, secret := range [][]byte{[]byte(".."), []byte("part/part"), []byte("%2fadmin")} {
		if _, _, err := injectCredential(policy, target, make(http.Header), nil, secret); errorCode(err) != "secret_invalid" {
			t.Fatalf("unsafe path credential accepted: %q (%v)", secret, err)
		}
	}
}

func TestExecutorOwnsTLSInjectionDNSPinningAndResponseBounds(t *testing.T) {
	const secretText = "broker-only-secret"
	seen := make(chan error, 1)
	server := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != "GET" || request.URL.Path != "/v1/check" {
			seen <- fmt.Errorf("unexpected request target")
			writer.WriteHeader(http.StatusBadRequest)
			return
		}
		if request.Header.Get("Authorization") != "Bearer "+secretText {
			seen <- fmt.Errorf("credential was not injected")
			writer.WriteHeader(http.StatusUnauthorized)
			return
		}
		seen <- nil
		writer.Header().Set("Content-Type", "text/plain")
		writer.Header().Set("X-Credential-Echo", secretText)
		_, _ = io.WriteString(writer, "ok:"+secretText)
	}))
	defer server.Close()

	serverURL, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.ParseUint(serverURL.Port(), 10, 16)
	if err != nil {
		t.Fatal(err)
	}
	host := "example.com"
	if names := server.Certificate().DNSNames; len(names) > 0 {
		host = strings.ToLower(names[0])
	}
	pool := x509.NewCertPool()
	pool.AddCert(server.Certificate())
	resolver := fixedResolver{addresses: []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}}
	policy := httpPolicy()
	policy.Host = host
	policy.Port = uint16(port)
	policy.AllowPrivateNetwork = true
	binding := contract.UseBinding{Policy: policy, Limits: contract.UseLimits{MaxConcurrentRequests: 1}}
	request := Request{Method: "GET", URL: "https://" + net.JoinHostPort(host, serverURL.Port()) + "/v1/check"}
	secret := opaque.New([]byte(secretText))
	defer secret.Destroy()

	response, err := NewExecutor(Config{Resolver: resolver, RootCAs: pool}).Execute(context.Background(), binding, request, secret)
	if err != nil {
		t.Fatalf("execute: %v", err)
	}
	if err := <-seen; err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(response.Body, []byte(secretText)) || !bytes.Contains(response.Body, []byte("[redacted]")) {
		t.Fatalf("response body was not redacted: %q", response.Body)
	}
	defer clear(response.Body)
	for _, header := range response.Headers {
		if strings.Contains(header.Value, secretText) {
			t.Fatalf("response header exposed credential: %#v", header)
		}
	}
}

func TestResponseLimitRejectsUnknownLengthOverflow(t *testing.T) {
	policy := httpPolicy()
	policy.MaxResponseBytes = 4
	result := &http.Response{StatusCode: 200, ContentLength: -1, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("12345"))}
	if _, err := readResponse(result, policy, []byte("secret")); errorCode(err) != "response_too_large" {
		t.Fatalf("oversized response accepted: %v", err)
	}
}

func TestResponseLimitIncludesRedactionExpansion(t *testing.T) {
	policy := httpPolicy()
	policy.MaxResponseBytes = 4
	result := &http.Response{StatusCode: 200, ContentLength: -1, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("aaaa"))}
	if _, err := readResponse(result, policy, []byte("a")); errorCode(err) != "response_too_large" {
		t.Fatalf("redaction expansion exceeded response bound without rejection: %v", err)
	}
}

func FuzzValidateURL(f *testing.F) {
	policy := httpPolicy()
	for _, seed := range []string{
		"https://api.example.com/v1/items",
		"https://127.0.0.1/v1/items",
		"https://api.example.com/v1%2fadmin",
		"https://user@api.example.com/v1/items",
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, raw string) {
		_, _ = validateURL(policy, raw)
	})
}
