package httpbroker

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
)

func TestCompatibilityProxyRequiresCapabilityAndMarker(t *testing.T) {
	const secretText = "broker-only-secret"
	upstream := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Header.Get("Proxy-Connection") != "" || request.Header.Get("X-Client-Hop") != "" {
			http.Error(writer, "proxy transport header forwarded", http.StatusBadRequest)
			return
		}
		if request.Header.Get("Authorization") != "Bearer "+secretText {
			http.Error(writer, "missing credential", http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(writer, secretText)
	}))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	port, _ := strconv.ParseUint(target.Port(), 10, 16)
	policy := contract.HTTPPolicy{Protocol: "http", Transport: "proxy", Scheme: "http", Host: "127.0.0.1", Port: uint16(port), Methods: []string{"GET"}, PathPrefixes: []string{"/v1/"}, Injection: contract.HTTPInjection{Type: "bearer"}, AllowPrivateNetwork: true, MaxRequestBytes: 1024, MaxResponseBytes: 1024, ResponseMode: "full"}
	now := time.Now()
	ca, err := NewCertificateAuthority(now, now.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	proxy, err := StartCompatibilityProxy(CompatibilityConfig{Binding: contract.UseBinding{Policy: policy}, Marker: "easy-vault:session", Capability: []byte("0123456789abcdef"), Executor: NewExecutor(Config{}), CA: ca, Authorize: func(context.Context) (*opaque.Bytes, error) { return opaque.New([]byte(secretText)), nil }})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	proxyURL, _ := url.Parse(proxy.URL())
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)}}
	denied, err := client.Get(upstream.URL + "/v1/items")
	if err != nil {
		t.Fatal(err)
	}
	denied.Body.Close()
	if denied.StatusCode != http.StatusProxyAuthRequired {
		t.Fatalf("missing proxy capability status=%d", denied.StatusCode)
	}

	proxyURL.User = url.UserPassword(proxyCredentialUser, "0123456789abcdef")
	client.Transport = &http.Transport{Proxy: http.ProxyURL(proxyURL)}
	denied, err = client.Get(upstream.URL + "/v1/items")
	if err != nil {
		t.Fatal(err)
	}
	denied.Body.Close()
	if denied.StatusCode != http.StatusForbidden {
		t.Fatalf("missing marker status=%d", denied.StatusCode)
	}

	request, _ := http.NewRequest(http.MethodGet, upstream.URL+"/v1/items", nil)
	request.Header.Set("Authorization", "Bearer easy-vault:session")
	request.Header.Set("Proxy-Connection", "Keep-Alive")
	request.Header.Set("Connection", "X-Client-Hop")
	request.Header.Set("X-Client-Hop", "remove-me")
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK || bytes.Contains(body, []byte(secretText)) || !bytes.Contains(body, redactionMarker) {
		t.Fatalf("compatibility request leaked or failed: status=%d body=%q", response.StatusCode, body)
	}
}

func TestCompatibilityHeadersConsumeOnlyProxyTransportFields(t *testing.T) {
	headers := http.Header{
		"Connection":          {"X-Client-Hop"},
		"Proxy-Connection":    {"Keep-Alive"},
		"X-Client-Hop":        {"remove-me"},
		"Authorization":       {"Bearer easy-vault:session"},
		"X-Application-Value": {"preserve-me"},
	}

	prepared := compatibilityRequestHeaders(headers)
	values := make(http.Header)
	for _, header := range prepared {
		values.Add(header.Name, header.Value)
	}
	if values.Get("Connection") != "" || values.Get("Proxy-Connection") != "" || values.Get("X-Client-Hop") != "" {
		t.Fatalf("proxy transport fields were retained: %#v", values)
	}
	if values.Get("Authorization") != "Bearer easy-vault:session" || values.Get("X-Application-Value") != "preserve-me" {
		t.Fatalf("application fields were removed: %#v", values)
	}
}

func TestCompatibilityCAExportsOnlyAValidPublicCertificate(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	expiresAt := now.Add(time.Hour)
	ca, err := NewCertificateAuthority(now, expiresAt)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(ca.PublicPEM()) {
		t.Fatal("public CA certificate was invalid")
	}
	child, err := ca.certificateFor("api.example.com")
	if err != nil {
		t.Fatal(err)
	}
	certificate, err := x509.ParseCertificate(child.certificate)
	if err != nil {
		t.Fatal(err)
	}
	if !certificate.NotAfter.Equal(expiresAt) {
		t.Fatalf("child certificate expiry=%s, want %s", certificate.NotAfter, expiresAt)
	}
	if _, err := certificate.Verify(x509.VerifyOptions{DNSName: "api.example.com", Roots: pool, CurrentTime: now}); err != nil {
		t.Fatalf("child certificate was not trusted for the requested lifetime: %v", err)
	}
}

func TestCompatibilityCARejectsAnExpiredLifetime(t *testing.T) {
	now := time.Now()
	if _, err := NewCertificateAuthority(now, now); err == nil {
		t.Fatal("expired certificate authority lifetime was accepted")
	}
}

func TestCompatibilityJSONPointerRequiresExactMarker(t *testing.T) {
	policy := contract.HTTPPolicy{
		Injection: contract.HTTPInjection{Type: "json-pointer", Pointer: "/auth/apiKey"},
	}
	request := Request{
		URL:  "https://api.example.test/v1/search",
		Body: []byte(`{"auth":{"apiKey":"easy-vault:session"},"query":"safe"}`),
	}

	prepared, err := prepareCompatibilityRequest(policy, "easy-vault:session", request)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(prepared.Body, []byte(`"apiKey":""`)) || bytes.Contains(prepared.Body, []byte("easy-vault:session")) {
		t.Fatalf("marker was not removed from prepared body: %s", prepared.Body)
	}

	request.Body = []byte(`{"auth":{"apiKey":"wrong"},"query":"easy-vault:session"}`)
	if _, err := prepareCompatibilityRequest(policy, "easy-vault:session", request); errorCode(err) != "marker_denied" {
		t.Fatalf("marker outside the approved pointer was accepted: %v", err)
	}
}

func TestCompatibilityProxyInterceptsHTTPSWithChildCAOnly(t *testing.T) {
	const secretText = "broker-only-secret"
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Header.Get("Authorization") != "Bearer "+secretText {
			http.Error(writer, "missing credential", http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(writer, secretText)
	}))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	port, _ := strconv.ParseUint(target.Port(), 10, 16)
	host := upstream.Certificate().DNSNames[0]
	upstreamRoots := x509.NewCertPool()
	upstreamRoots.AddCert(upstream.Certificate())
	now := time.Now()
	ca, err := NewCertificateAuthority(now, now.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	policy := contract.HTTPPolicy{Protocol: "http", Transport: "proxy", Scheme: "https", Host: host, Port: uint16(port), Methods: []string{"GET"}, PathPrefixes: []string{"/v1/"}, Injection: contract.HTTPInjection{Type: "bearer"}, AllowPrivateNetwork: true, MaxRequestBytes: 1024, MaxResponseBytes: 1024, ResponseMode: "full"}
	proxy, err := StartCompatibilityProxy(CompatibilityConfig{Binding: contract.UseBinding{Policy: policy}, Marker: "easy-vault:session", Capability: []byte("0123456789abcdef"), Executor: NewExecutor(Config{RootCAs: upstreamRoots, Resolver: fixedResolver{addresses: []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}}}), CA: ca, Authorize: func(context.Context) (*opaque.Bytes, error) { return opaque.New([]byte(secretText)), nil }})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	proxyURL, _ := url.Parse(proxy.URL())
	proxyURL.User = url.UserPassword(proxyCredentialUser, "0123456789abcdef")
	childRoots := x509.NewCertPool()
	childRoots.AppendCertsFromPEM(ca.PublicPEM())
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL), TLSClientConfig: &tls.Config{RootCAs: childRoots}}}
	request, _ := http.NewRequest(http.MethodGet, "https://"+net.JoinHostPort(host, target.Port())+"/v1/items", nil)
	request.Header.Set("Authorization", "Bearer easy-vault:session")
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK || bytes.Contains(body, []byte(secretText)) || !bytes.Contains(body, redactionMarker) {
		t.Fatalf("HTTPS compatibility request leaked or failed: status=%d body=%q", response.StatusCode, body)
	}
}
