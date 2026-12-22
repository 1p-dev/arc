package httpbroker

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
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

const (
	graphDownloadKey = "@microsoft.graph.downloadUrl"
	legacyDownload   = "@content.downloadUrl"
	samplePreSigned  = "https://public.dm.files.1drv.com/y4mAbCd?download&psid=1"
	sampleThumbURL   = "https://westeurope1-mediap.svc.ms/thumb?sig=opaque"
	samplePreviewURL = "https://onedrive.live.com/embed?resid=ABC&authkey=opaque"
	samplePreview    = `{"getUrl":"` + samplePreviewURL + `","postParameters":"param1=value&param2=another%20value","postUrl":"https://contoso.sharepoint.com/_layouts/15/embed_by_post","webUrl":"https://contoso.sharepoint.com/item"}`
	expectedLeftOut  = "[left out: a link that opens it with no sign-in]"
)

func graphTokenFreeRules() []contract.HTTPTokenFreeLinkRule {
	return []contract.HTTPTokenFreeLinkRule{
		{Keys: []string{graphDownloadKey, legacyDownload, "thumbnails"}},
		{Keys: []string{"url"}, OnPathsWith: "/thumbnails"},
		{Keys: []string{"getUrl", "postUrl", "postParameters"}, OnPathsWith: "/preview"},
	}
}

func sampleGraphListing() string {
	return `{"@odata.context":"https://graph.microsoft.com/v1.0/$metadata#users('me')/drive/root/children","value":[` +
		`{"@microsoft.graph.downloadUrl":"` + samplePreSigned + `","@content.downloadUrl":"` + samplePreSigned + `&old","id":"1","name":"Book.xlsx","thumbnails":[{"id":"0","small":{"url":"` + sampleThumbURL + `"}}]},` +
		`{"id":"2","name":"notes.txt","webUrl":"https://onedrive.live.com/?id=2","thumbnails":[]}` +
		`]}`
}

func assertPreviewStripped(t *testing.T, body []byte) {
	t.Helper()
	var parsed map[string]any
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatalf("stripped preview is not valid JSON: %v (%s)", err, body)
	}
	for _, key := range []string{"getUrl", "postUrl", "postParameters"} {
		if parsed[key] != expectedLeftOut {
			t.Fatalf("preview %s survived stripping: %s", key, body)
		}
	}
	if parsed["webUrl"] != "https://contoso.sharepoint.com/item" {
		t.Fatalf("preview webUrl was altered: %s", body)
	}
}

func TestWithoutTokenFreeLinksStripsValuesAndHandlesEdgeCases(t *testing.T) {
	stripped, err := withoutTokenFreeLinks([]byte(sampleGraphListing()), []string{graphDownloadKey, legacyDownload, "thumbnails"}, 64*1024)
	if err != nil {
		t.Fatalf("withoutTokenFreeLinks: %v", err)
	}
	if bytes.Contains(stripped, []byte("1drv.com")) || bytes.Contains(stripped, []byte("svc.ms")) {
		t.Fatalf("pre-signed link survived stripping: %s", stripped)
	}
	var parsed struct {
		Value []map[string]any `json:"value"`
	}
	if err := json.Unmarshal(stripped, &parsed); err != nil {
		t.Fatalf("stripped response is not valid JSON: %v (%s)", err, stripped)
	}
	if parsed.Value[0][graphDownloadKey] != expectedLeftOut ||
		parsed.Value[0][legacyDownload] != expectedLeftOut ||
		parsed.Value[0]["thumbnails"] != expectedLeftOut {
		t.Fatalf("unexpected stripped first item: %#v", parsed.Value[0])
	}
	if parsed.Value[1]["webUrl"] != "https://onedrive.live.com/?id=2" {
		t.Fatalf("authenticated webUrl was modified: %#v", parsed.Value[1])
	}
	if thumbs, ok := parsed.Value[1]["thumbnails"].([]any); !ok || len(thumbs) != 0 {
		t.Fatalf("empty thumbnails array was altered: %#v", parsed.Value[1]["thumbnails"])
	}

	// Escaped JSON key name (\u006c -> l) is caught too.
	escaped := []byte(`{"@microsoft.graph.downloadUr\u006c":"` + samplePreSigned + `","id":"1"}`)
	out, err := withoutTokenFreeLinks(escaped, []string{graphDownloadKey}, 4096)
	if err != nil {
		t.Fatalf("escaped key: %v", err)
	}
	if bytes.Contains(out, []byte("1drv.com")) {
		t.Fatalf("escaped key link survived: %s", out)
	}

	// A string value that merely looks like a key is never touched.
	decoy := []byte(`{"name":"\"@microsoft.graph.downloadUrl\": \"https://1drv.com/x\"","note":"@microsoft.graph.downloadUrl"}`)
	out, err = withoutTokenFreeLinks(decoy, []string{graphDownloadKey}, 4096)
	if err != nil {
		t.Fatalf("decoy: %v", err)
	}
	if !bytes.Equal(out, decoy) {
		t.Fatalf("decoy value was altered: %s", out)
	}

	// Truncated link value is cut before the key rather than partially leaked.
	whole := sampleGraphListing()
	cutAt := strings.Index(whole, samplePreSigned) + 18
	out, err = withoutTokenFreeLinks([]byte(whole[:cutAt]), []string{graphDownloadKey}, 64*1024)
	if err != nil {
		t.Fatalf("truncated: %v", err)
	}
	if bytes.Contains(out, []byte("1drv.com")) {
		t.Fatalf("partial link leaked from truncated body: %s", out)
	}

	// Case-insensitive path scoping catches /Thumbnails as well as /thumbnails.
	keys := tokenFreeLinkKeys(graphTokenFreeRules(), "/v1.0/me/drive/items/1/Thumbnails")
	if !contains(keys, "url") {
		t.Fatalf("expected case-insensitive /Thumbnails path to include url, got %v", keys)
	}
	if contains(tokenFreeLinkKeys(graphTokenFreeRules(), "/v1.0/me/drive/root/children"), "url") {
		t.Fatal("children listing should not strip generic url key")
	}

	// The preview call's viewer links open the file with no sign-in; the same keys elsewhere are left alone.
	previewKeys := tokenFreeLinkKeys(graphTokenFreeRules(), "/v1.0/drives/b!x/items/1/Preview")
	listingKeys := tokenFreeLinkKeys(graphTokenFreeRules(), "/v1.0/me/drive/root/children")
	for _, key := range []string{"getUrl", "postUrl", "postParameters"} {
		if !contains(previewKeys, key) {
			t.Fatalf("expected preview path to include %s, got %v", key, previewKeys)
		}
		if contains(listingKeys, key) {
			t.Fatalf("children listing should not strip %s", key)
		}
	}
	out, err = withoutTokenFreeLinks([]byte(samplePreview), previewKeys, 4096)
	if err != nil {
		t.Fatalf("preview: %v", err)
	}
	assertPreviewStripped(t, out)
}

func TestExecutorStripsTokenFreeLinksOnStructuredAndCompressedResponses(t *testing.T) {
	var seenAcceptEncoding string
	server := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		seenAcceptEncoding = request.Header.Get("Accept-Encoding")
		switch request.URL.Path {
		case "/v1.0/me/drive/root/children":
			writer.Header().Set("Content-Type", "application/json; charset=utf-8")
			_, _ = io.WriteString(writer, sampleGraphListing())
		case "/v1.0/me/drive/items/1/Thumbnails":
			writer.Header().Set("Content-Type", "application/json")
			writer.Header().Set("Content-Encoding", "gzip")
			gz := gzip.NewWriter(writer)
			_, _ = io.WriteString(gz, `{"value":[{"id":"0","large":{"url":"`+sampleThumbURL+`"}}]}`)
			_ = gz.Close()
		case "/v1.0/me/drive/items/1/preview":
			writer.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(writer, samplePreview)
		case "/v1.0/me/drive/items/1/unsupported":
			writer.Header().Set("Content-Type", "application/json")
			writer.Header().Set("Content-Encoding", "br")
			_, _ = io.WriteString(writer, "compressed-bytes")
		case "/v1.0/me/drive/items/1/redirect-to-thumbs":
			http.Redirect(writer, request, "/v1.0/me/drive/items/1/Thumbnails", http.StatusFound)
		default:
			writer.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	serverURL, _ := url.Parse(server.URL)
	port, _ := strconv.ParseUint(serverURL.Port(), 10, 16)
	host := strings.ToLower(server.Certificate().DNSNames[0])
	pool := x509.NewCertPool()
	pool.AddCert(server.Certificate())
	resolver := fixedResolver{addresses: []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}}

	policy := httpPolicy()
	policy.Host = host
	policy.Port = uint16(port)
	policy.PathPrefixes = []string{"/v1.0/me/drive"}
	policy.Methods = []string{"GET", "POST"}
	policy.TokenFreeLinks = graphTokenFreeRules()
	policy.AllowPrivateNetwork = true
	policy.MaxResponseBytes = 64 * 1024
	binding := contract.UseBinding{Policy: policy, Limits: contract.UseLimits{MaxConcurrentRequests: 1}}

	executor := NewExecutor(Config{Resolver: resolver, RootCAs: pool})
	secret := opaque.New([]byte("graph-access-token"))
	defer secret.Destroy()

	// 1. Plain listing: client sends Accept-Encoding: gzip, broker overrides to identity and strips links.
	resp, err := executor.Execute(context.Background(), binding, Request{
		Method:  "GET",
		URL:     "https://" + net.JoinHostPort(host, serverURL.Port()) + "/v1.0/me/drive/root/children",
		Headers: []contract.Header{{Name: "Accept-Encoding", Value: "gzip, br"}},
	}, secret)
	if err != nil {
		t.Fatalf("listing execute: %v", err)
	}
	if seenAcceptEncoding != "identity" {
		t.Fatalf("expected Accept-Encoding: identity upstream, got %q", seenAcceptEncoding)
	}
	if bytes.Contains(resp.Body, []byte("1drv.com")) || bytes.Contains(resp.Body, []byte("svc.ms")) {
		t.Fatalf("pre-signed URLs survived broker structured Execute: %s", resp.Body)
	}
	if !bytes.Contains(resp.Body, []byte(expectedLeftOut)) || !bytes.Contains(resp.Body, []byte("Book.xlsx")) {
		t.Fatalf("expected redacted marker and file metadata, got: %s", resp.Body)
	}

	// 2. Upstream returns gzip anyway on /Thumbnails: broker decompresses, strips Content-Encoding, and strips url.
	thumbResp, err := executor.Execute(context.Background(), binding, Request{
		Method: "GET",
		URL:    "https://" + net.JoinHostPort(host, serverURL.Port()) + "/v1.0/me/drive/items/1/Thumbnails",
	}, secret)
	if err != nil {
		t.Fatalf("thumbnails execute: %v", err)
	}
	if bytes.Contains(thumbResp.Body, []byte("svc.ms")) || !bytes.Contains(thumbResp.Body, []byte(expectedLeftOut)) {
		t.Fatalf("gzipped thumbnail URL survived broker: %s", thumbResp.Body)
	}
	for _, header := range thumbResp.Headers {
		if strings.EqualFold(header.Name, "Content-Encoding") {
			t.Fatalf("stale Content-Encoding header remained after decompression: %#v", header)
		}
	}

	// 2b. The preview call's viewer link is stripped too.
	previewResp, err := executor.Execute(context.Background(), binding, Request{
		Method: "POST",
		URL:    "https://" + net.JoinHostPort(host, serverURL.Port()) + "/v1.0/me/drive/items/1/preview",
	}, secret)
	if err != nil {
		t.Fatalf("preview execute: %v", err)
	}
	assertPreviewStripped(t, previewResp.Body)

	// 3. Unsupported Content-Encoding on a JSON response where link rules apply fails closed.
	if _, err := executor.Execute(context.Background(), binding, Request{
		Method: "GET",
		URL:    "https://" + net.JoinHostPort(host, serverURL.Port()) + "/v1.0/me/drive/items/1/unsupported",
	}, secret); errorCode(err) != "upstream_failed" {
		t.Fatalf("unsupported encoding should fail closed, got: %v", err)
	}

	// 4. Same-origin redirect onto a path matching OnPathsWith still strips path-scoped keys.
	redirectBinding := binding
	redirectBinding.Policy.AllowSameOriginRedirects = true
	redirectResp, err := executor.Execute(context.Background(), redirectBinding, Request{
		Method: "GET",
		URL:    "https://" + net.JoinHostPort(host, serverURL.Port()) + "/v1.0/me/drive/items/1/redirect-to-thumbs",
	}, secret)
	if err != nil {
		t.Fatalf("redirect thumbnails execute: %v", err)
	}
	if bytes.Contains(redirectResp.Body, []byte("svc.ms")) || !bytes.Contains(redirectResp.Body, []byte(expectedLeftOut)) {
		t.Fatalf("redirected thumbnail URL survived broker: %s", redirectResp.Body)
	}
}

func TestCompatibilityProxyStripsTokenFreeLinksFromGraphResponses(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(writer, sampleGraphListing())
	}))
	defer upstream.Close()

	upstreamURL, _ := url.Parse(upstream.URL)
	port, _ := strconv.ParseUint(upstreamURL.Port(), 10, 16)
	host := strings.ToLower(upstream.Certificate().DNSNames[0])
	upstreamPool := x509.NewCertPool()
	upstreamPool.AddCert(upstream.Certificate())
	resolver := fixedResolver{addresses: []net.IPAddr{{IP: net.ParseIP("127.0.0.1")}}}

	policy := httpPolicy()
	policy.Transport = contract.HTTPTransportProxy
	policy.Host = host
	policy.Port = uint16(port)
	policy.PathPrefixes = []string{"/v1.0/me/drive"}
	policy.TokenFreeLinks = graphTokenFreeRules()
	policy.AllowPrivateNetwork = true
	policy.MaxResponseBytes = 64 * 1024

	ca, err := NewCertificateAuthority(time.Now(), time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	capability := []byte("0123456789abcdef0123456789abcdef")
	marker := "player-one-vault:test-session"
	proxy, err := StartCompatibilityProxy(CompatibilityConfig{
		Binding:    contract.UseBinding{Policy: policy, Limits: contract.UseLimits{MaxConcurrentRequests: 1}},
		Marker:     marker,
		Capability: capability,
		Executor:   NewExecutor(Config{Resolver: resolver, RootCAs: upstreamPool}),
		CA:         ca,
		Authorize: func(context.Context) (*opaque.Bytes, error) {
			return opaque.New([]byte("graph-live-access-token")), nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()

	proxyURL, err := url.Parse(proxy.URL())
	if err != nil {
		t.Fatal(err)
	}
	proxyURL.User = url.UserPassword(proxyCredentialUser, string(capability))
	proxyPool := x509.NewCertPool()
	proxyPool.AppendCertsFromPEM(ca.PublicPEM())
	client := &http.Client{
		Transport: &http.Transport{
			Proxy:           http.ProxyURL(proxyURL),
			TLSClientConfig: &tls.Config{RootCAs: proxyPool, MinVersion: tls.VersionTLS12},
		},
	}

	req, err := http.NewRequest(http.MethodGet, "https://"+net.JoinHostPort(host, upstreamURL.Port())+"/v1.0/me/drive/root/children", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+marker)
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("proxy request: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("unexpected proxy status %d: %s", resp.StatusCode, body)
	}
	if bytes.Contains(body, []byte("1drv.com")) || bytes.Contains(body, []byte("svc.ms")) {
		t.Fatalf("pre-signed Graph URLs leaked through Vault compatibility proxy: %s", body)
	}
	if !bytes.Contains(body, []byte(expectedLeftOut)) || !bytes.Contains(body, []byte("Book.xlsx")) {
		t.Fatalf("expected stripped marker and listing metadata, got: %s", body)
	}
}
