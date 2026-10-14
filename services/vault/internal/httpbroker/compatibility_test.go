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
	"strings"
	"testing"
	"time"

	"github.com/1p-dev/1p/services/vault/internal/contract"
	"github.com/1p-dev/1p/services/vault/internal/opaque"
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
	proxy, err := StartCompatibilityProxy(CompatibilityConfig{Binding: contract.UseBinding{Policy: policy}, Marker: "player-one-vault:session", Capability: []byte("0123456789abcdef"), Executor: NewExecutor(Config{}), CA: ca, Authorize: func(context.Context) (*opaque.Bytes, error) { return opaque.New([]byte(secretText)), nil }})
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
	request.Header.Set("Authorization", "Bearer player-one-vault:session")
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
		"Authorization":       {"Bearer player-one-vault:session"},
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
	if values.Get("Authorization") != "Bearer player-one-vault:session" || values.Get("X-Application-Value") != "preserve-me" {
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
		Body: []byte(`{"auth":{"apiKey":"player-one-vault:session"},"query":"safe"}`),
	}

	prepared, err := prepareCompatibilityRequest(policy, "player-one-vault:session", request)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(prepared.Body, []byte(`"apiKey":""`)) || bytes.Contains(prepared.Body, []byte("player-one-vault:session")) {
		t.Fatalf("marker was not removed from prepared body: %s", prepared.Body)
	}

	request.Body = []byte(`{"auth":{"apiKey":"wrong"},"query":"player-one-vault:session"}`)
	if _, err := prepareCompatibilityRequest(policy, "player-one-vault:session", request); errorCode(err) != "marker_denied" {
		t.Fatalf("marker outside the approved pointer was accepted: %v", err)
	}
}

func TestCompatibilityProxyServesPublicTargetWithoutCredential(t *testing.T) {
	const secretText = "broker-only-secret"
	const discoveryBody = "public-discovery-document"
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if strings.HasPrefix(request.URL.Path, "/discovery/v1/") {
			if request.Header.Get("Authorization") != "" {
				http.Error(writer, "credential forwarded to a public target", http.StatusBadRequest)
				return
			}
			_, _ = io.WriteString(writer, discoveryBody)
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
	host := upstream.Certificate().DNSNames[0]
	upstreamRoots := x509.NewCertPool()
	upstreamRoots.AddCert(upstream.Certificate())
	now := time.Now()
	ca, err := NewCertificateAuthority(now, now.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	policy := contract.HTTPPolicy{
		Protocol: "http", Transport: "proxy", Scheme: "https", Host: host, Port: uint16(port),
		Methods: []string{"GET"}, PathPrefixes: []string{"/v1/"},
		PublicTargets: []contract.HTTPPublicTarget{{
			Host: host, Port: uint16(port), Methods: []string{"GET", "HEAD"}, PathPrefixes: []string{"/discovery/v1/"},
		}},
		Injection: contract.HTTPInjection{Type: "bearer"}, AllowPrivateNetwork: true,
		MaxRequestBytes: 1024, MaxResponseBytes: 1024, ResponseMode: "full",
	}
	authorizeCalls := 0
	proxy, err := StartCompatibilityProxy(CompatibilityConfig{
		Binding: contract.UseBinding{Policy: policy}, Marker: "player-one-vault:session", Capability: []byte("0123456789abcdef"),
		Executor: NewExecutor(Config{RootCAs: upstreamRoots, Resolver: fixedResolver{addresses: []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}}}),
		CA:       ca,
		Authorize: func(context.Context) (*opaque.Bytes, error) {
			authorizeCalls++
			return opaque.New([]byte(secretText)), nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	proxyURL, _ := url.Parse(proxy.URL())
	proxyURL.User = url.UserPassword(proxyCredentialUser, "0123456789abcdef")
	childRoots := x509.NewCertPool()
	childRoots.AppendCertsFromPEM(ca.PublicPEM())
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL), TLSClientConfig: &tls.Config{RootCAs: childRoots}}}
	authority := net.JoinHostPort(host, target.Port())
	markedRequest := func(rawURL string) *http.Request {
		request, _ := http.NewRequest(http.MethodGet, rawURL, nil)
		request.Header.Set("Authorization", "Bearer player-one-vault:session")
		return request
	}

	denied, err := client.Do(markedRequest("https://" + authority + "/forbidden/path"))
	if err != nil {
		t.Fatal(err)
	}
	denied.Body.Close()
	if denied.StatusCode != http.StatusForbidden {
		t.Fatalf("path outside both lanes status=%d", denied.StatusCode)
	}
	credentialCallsAfterDenied := authorizeCalls

	allowed, err := client.Do(markedRequest("https://" + authority + "/v1/items"))
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(allowed.Body)
	allowed.Body.Close()
	if allowed.StatusCode != http.StatusOK || !bytes.Contains(body, redactionMarker) {
		t.Fatalf("credential lane failed: status=%d body=%q", allowed.StatusCode, body)
	}
	credentialCalls := authorizeCalls
	if credentialCalls <= credentialCallsAfterDenied-1 {
		t.Fatalf("credential lane did not authorize: calls=%d", credentialCalls)
	}

	public, err := client.Do(markedRequest("https://" + authority + "/discovery/v1/apis/gmail/v1/rest"))
	if err != nil {
		t.Fatal(err)
	}
	body, _ = io.ReadAll(public.Body)
	public.Body.Close()
	if public.StatusCode != http.StatusOK || !bytes.Equal(body, []byte(discoveryBody)) {
		t.Fatalf("public lane failed: status=%d body=%q", public.StatusCode, body)
	}
	if authorizeCalls != credentialCalls {
		t.Fatalf("public lane released a credential: calls=%d, want %d", authorizeCalls, credentialCalls)
	}

	if _, err := client.Do(markedRequest("https://blocked.example.test/anything")); err == nil {
		t.Fatal("CONNECT to a host outside the policy was tunnelled")
	}

	denials := proxy.Denials()
	foundPath, foundConnect := false, false
	for _, denial := range denials {
		if denial.Reason == "path_denied" && denial.Path == "/forbidden/path" && denial.Method == http.MethodGet {
			foundPath = true
		}
		if denial.Reason == "destination_denied" && denial.Method == http.MethodConnect &&
			strings.HasPrefix(denial.Authority, "blocked.example.test") {
			foundConnect = true
		}
	}
	if !foundPath || !foundConnect {
		t.Fatalf("denials were not recorded: %#v", denials)
	}
}

func TestCompatibilityProxyLaneSelection(t *testing.T) {
	proxy := &CompatibilityProxy{policy: contract.HTTPPolicy{
		Protocol: "http", Transport: "proxy", Scheme: "https", Host: "gmail.googleapis.com", Port: 443,
		Methods: []string{"GET"}, PathPrefixes: []string{"/gmail/v1/"},
		PublicTargets: []contract.HTTPPublicTarget{
			{Host: "www.googleapis.com", Port: 443, Methods: []string{"GET"}, PathPrefixes: []string{"/discovery/v1/"}},
			{Host: "gmail.googleapis.com", Port: 443, Methods: []string{"GET"}, PathPrefixes: []string{"/$discovery/"}},
		},
		Injection:       contract.HTTPInjection{Type: "bearer"},
		MaxRequestBytes: 1024, MaxResponseBytes: 1024, ResponseMode: "full",
	}}

	if host, ok := proxy.allowedAuthorityHost("GMAIL.googleapis.com:443"); !ok || host != "gmail.googleapis.com" {
		t.Fatalf("credential authority was not allowed: %q %v", host, ok)
	}
	if host, ok := proxy.allowedAuthorityHost("www.googleapis.com:443"); !ok || host != "www.googleapis.com" {
		t.Fatalf("public authority was not allowed: %q %v", host, ok)
	}
	if _, ok := proxy.allowedAuthorityHost("www.googleapis.com:8443"); ok {
		t.Fatal("public authority with a foreign port was allowed")
	}
	if _, ok := proxy.allowedAuthorityHost("evil.example.test:443"); ok {
		t.Fatal("foreign authority was allowed")
	}

	credentialURL, _ := url.Parse("https://gmail.googleapis.com/gmail/v1/users/me/messages")
	if public := proxy.publicTargetFor("gmail.googleapis.com", credentialURL); public != nil {
		t.Fatal("credential path was routed to the public lane")
	}
	discoveryURL, _ := url.Parse("https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest")
	if public := proxy.publicTargetFor("www.googleapis.com", discoveryURL); public == nil || public.Host != "www.googleapis.com" {
		t.Fatal("discovery path was not routed to the public lane")
	}
	sameHostDiscoveryURL, _ := url.Parse("https://gmail.googleapis.com/$discovery/rest")
	if public := proxy.publicTargetFor("gmail.googleapis.com", sameHostDiscoveryURL); public == nil {
		t.Fatal("same-host public path was not routed to the public lane")
	}
	otherURL, _ := url.Parse("https://www.googleapis.com/oauth2/v4/token")
	if public := proxy.publicTargetFor("www.googleapis.com", otherURL); public != nil {
		t.Fatal("unlisted path on a public host was routed to the public lane")
	}

	stripped := proxy.stripCredentialHeaders([]contract.Header{
		{Name: "authorization", Value: "Bearer player-one-vault:session"},
		{Name: "Accept", Value: "application/json"},
	})
	if len(stripped) != 1 || stripped[0].Name != "Accept" {
		t.Fatalf("credential headers were not stripped: %#v", stripped)
	}

	for index := 0; index < maxRecordedProxyDenials+5; index++ {
		proxy.recordDenial("GET", "evil.example.test:443", "/p"+strconv.Itoa(index), "destination_denied")
	}
	proxy.recordDenial("GET", "evil.example.test:443", "/p0", "destination_denied")
	denials := proxy.Denials()
	if len(denials) != maxRecordedProxyDenials {
		t.Fatalf("denial cap was not applied: %d", len(denials))
	}
	if denials[0].Count != 2 {
		t.Fatalf("repeated denial was not merged: %#v", denials[0])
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
	proxy, err := StartCompatibilityProxy(CompatibilityConfig{Binding: contract.UseBinding{Policy: policy}, Marker: "player-one-vault:session", Capability: []byte("0123456789abcdef"), Executor: NewExecutor(Config{RootCAs: upstreamRoots, Resolver: fixedResolver{addresses: []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}}}), CA: ca, Authorize: func(context.Context) (*opaque.Bytes, error) { return opaque.New([]byte(secretText)), nil }})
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
	request.Header.Set("Authorization", "Bearer player-one-vault:session")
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
