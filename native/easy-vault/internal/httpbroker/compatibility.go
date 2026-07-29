package httpbroker

import (
	"bufio"
	"bytes"
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
)

const proxyCredentialUser = "easy-vault"

type CertificateAuthority struct {
	certificate *x509.Certificate
	key         crypto.Signer
	publicPEM   []byte
	mu          sync.Mutex
	leaves      map[string]tlsCertificate
}

type tlsCertificate struct {
	certificate []byte
	key         crypto.PrivateKey
}

func NewCertificateAuthority(now time.Time, expiresAt time.Time) (*CertificateAuthority, error) {
	if !expiresAt.After(now) {
		return nil, errors.New("certificate authority lifetime is invalid")
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, err
	}
	certificate := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: "Easy Vault Compatibility CA"},
		NotBefore: now.Add(-time.Minute), NotAfter: expiresAt, IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, certificate, certificate, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	parsed, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, err
	}
	return &CertificateAuthority{certificate: parsed, key: key, publicPEM: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), leaves: make(map[string]tlsCertificate)}, nil
}

func (c *CertificateAuthority) PublicPEM() []byte { return append([]byte(nil), c.publicPEM...) }

func (c *CertificateAuthority) certificateFor(host string) (tlsCertificate, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if certificate, ok := c.leaves[host]; ok {
		return certificate, nil
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tlsCertificate{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return tlsCertificate{}, err
	}
	leaf := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: host}, DNSNames: []string{host},
		NotBefore: c.certificate.NotBefore, NotAfter: c.certificate.NotAfter, KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, leaf, c.certificate, &key.PublicKey, c.key)
	if err != nil {
		return tlsCertificate{}, err
	}
	result := tlsCertificate{certificate: der, key: key}
	c.leaves[host] = result
	return result, nil
}

type ProxyAuthorizer func(context.Context) (*opaque.Bytes, error)

type CompatibilityProxy struct {
	listener   net.Listener
	server     *http.Server
	policy     contract.HTTPPolicy
	marker     string
	capability []byte
	executor   *Executor
	authorize  ProxyAuthorizer
	ca         *CertificateAuthority
	cleanup    func()
}

type CompatibilityConfig struct {
	Binding    contract.UseBinding
	Marker     string
	Capability []byte
	Executor   *Executor
	Authorize  ProxyAuthorizer
	CA         *CertificateAuthority
	Cleanup    func()
}

func StartCompatibilityProxy(config CompatibilityConfig) (*CompatibilityProxy, error) {
	if config.Binding.Policy.Transport != contract.HTTPTransportProxy || config.Marker == "" || len(config.Capability) < 16 || config.Executor == nil || config.Authorize == nil || config.CA == nil {
		return nil, errors.New("compatibility proxy configuration is invalid")
	}
	if err := config.Binding.Policy.Validate(); err != nil {
		return nil, err
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	proxy := &CompatibilityProxy{listener: listener, policy: config.Binding.Policy, marker: config.Marker,
		capability: append([]byte(nil), config.Capability...), executor: config.Executor, authorize: config.Authorize, ca: config.CA}
	proxy.cleanup = config.Cleanup
	proxy.server = &http.Server{Handler: http.HandlerFunc(proxy.serveHTTP), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: maxRequestHeaderBytes}
	go func() { _ = proxy.server.Serve(listener) }()
	return proxy, nil
}

func (p *CompatibilityProxy) URL() string { return "http://" + p.listener.Addr().String() }
func (p *CompatibilityProxy) Close() error {
	clear(p.capability)
	if p.cleanup != nil {
		p.cleanup()
		p.cleanup = nil
	}
	return p.server.Close()
}

func (p *CompatibilityProxy) serveHTTP(writer http.ResponseWriter, request *http.Request) {
	if !p.authenticate(request) {
		writer.Header().Set("Proxy-Authenticate", `Basic realm="easy-vault"`)
		http.Error(writer, "proxy authentication required", http.StatusProxyAuthRequired)
		return
	}
	if request.Method == http.MethodConnect {
		p.serveConnect(writer, request)
		return
	}
	p.serveRequest(writer, request, request.URL, p.policy.Scheme)
}

func (p *CompatibilityProxy) authenticate(request *http.Request) bool {
	value := request.Header.Get("Proxy-Authorization")
	request.Header.Del("Proxy-Authorization")
	if !strings.HasPrefix(value, "Basic ") {
		return false
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(value, "Basic "))
	if err != nil {
		return false
	}
	defer clear(decoded)
	username, password, ok := strings.Cut(string(decoded), ":")
	return ok && username == proxyCredentialUser && subtle.ConstantTimeCompare([]byte(password), p.capability) == 1
}

func (p *CompatibilityProxy) serveConnect(writer http.ResponseWriter, request *http.Request) {
	if !p.matchesAuthority(request.Host) {
		http.Error(writer, "destination denied", http.StatusForbidden)
		return
	}
	hijacker, ok := writer.(http.Hijacker)
	if !ok {
		http.Error(writer, "proxy unavailable", http.StatusInternalServerError)
		return
	}
	connection, buffer, err := hijacker.Hijack()
	if err != nil {
		return
	}
	defer connection.Close()
	if _, err := buffer.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil || buffer.Flush() != nil {
		return
	}
	certificate, err := p.ca.certificateFor(p.policy.Host)
	if err != nil {
		return
	}
	tlsConnection := tlsServer(bufferedConn{Conn: connection, reader: buffer.Reader}, certificate, p.policy.Host)
	if err := tlsConnection.Handshake(); err != nil {
		return
	}
	inner, err := http.ReadRequest(bufio.NewReader(tlsConnection))
	if err != nil {
		return
	}
	defer inner.Body.Close()
	if !p.matchesAuthority(inner.Host) {
		return
	}
	target := &url.URL{Scheme: "https", Host: request.Host, Path: inner.URL.Path, RawPath: inner.URL.RawPath, RawQuery: inner.URL.RawQuery}
	response := &tlsResponseRecorder{header: make(http.Header)}
	p.serveRequest(response, inner, target, "https")
	_ = response.writeTo(tlsConnection)
}

func (p *CompatibilityProxy) serveRequest(writer responseWriter, request *http.Request, target *url.URL, expectedScheme string) {
	if target == nil || target.Scheme != expectedScheme || !p.matchesAuthority(target.Host) {
		http.Error(writer, "destination denied", http.StatusForbidden)
		return
	}
	body, err := io.ReadAll(io.LimitReader(request.Body, p.policy.MaxRequestBytes+1))
	if err != nil || int64(len(body)) > p.policy.MaxRequestBytes {
		clear(body)
		http.Error(writer, "request too large", http.StatusRequestEntityTooLarge)
		return
	}
	defer clear(body)
	headers := compatibilityRequestHeaders(request.Header)
	prepared, err := prepareCompatibilityRequest(p.policy, p.marker, Request{Method: request.Method, URL: target.String(), Headers: headers, Body: body, TimeoutMs: defaultTimeout})
	if err != nil {
		p.writePublicError(writer, err)
		return
	}
	secret, err := p.authorize(request.Context())
	if err != nil {
		http.Error(writer, "authorisation failed", http.StatusForbidden)
		return
	}
	defer secret.Destroy()
	response, err := p.executor.Execute(request.Context(), contract.UseBinding{Policy: p.policy, Limits: contract.UseLimits{MaxConcurrentRequests: 1}}, prepared, secret)
	if err != nil {
		p.writePublicError(writer, err)
		return
	}
	for _, header := range response.Headers {
		writer.Header().Add(header.Name, header.Value)
	}
	writer.WriteHeader(response.StatusCode)
	_, _ = writer.Write(response.Body)
	clear(response.Body)
}

// An HTTP proxy owns hop-by-hop transport headers. Consume them at the proxy
// boundary before the request enters the stricter structured broker lane. This
// includes non-standard Proxy-Connection, which curl sends to HTTP proxies, and
// any extension headers named by Connection or Proxy-Connection.
func compatibilityRequestHeaders(input http.Header) []contract.Header {
	consumed := make(map[string]struct{}, len(forbiddenRequestHeaders))
	for name := range forbiddenRequestHeaders {
		consumed[name] = struct{}{}
	}
	for _, connectionHeader := range []string{"Connection", "Proxy-Connection"} {
		for _, value := range input.Values(connectionHeader) {
			for _, token := range strings.Split(value, ",") {
				name := strings.ToLower(strings.TrimSpace(token))
				if validToken(name) {
					consumed[name] = struct{}{}
				}
			}
		}
	}

	headers := make([]contract.Header, 0, len(input))
	for name, values := range input {
		if _, owned := consumed[strings.ToLower(name)]; owned {
			continue
		}
		for _, value := range values {
			headers = append(headers, contract.Header{Name: name, Value: value})
		}
	}
	return headers
}

type responseWriter interface {
	Header() http.Header
	WriteHeader(int)
	Write([]byte) (int, error)
}
type tlsResponseRecorder struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (w *tlsResponseRecorder) Header() http.Header { return w.header }
func (w *tlsResponseRecorder) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
}
func (w *tlsResponseRecorder) Write(value []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.body.Write(value)
}
func (w *tlsResponseRecorder) writeTo(connection net.Conn) error {
	status := w.status
	if status == 0 {
		status = http.StatusOK
	}
	response := &http.Response{StatusCode: status, ProtoMajor: 1, ProtoMinor: 1, Header: w.header, Body: io.NopCloser(bytes.NewReader(w.body.Bytes())), ContentLength: int64(w.body.Len()), Close: true}
	return response.Write(connection)
}

func (p *CompatibilityProxy) writePublicError(writer responseWriter, err error) {
	_, message := PublicError(err)
	http.Error(writer, message, http.StatusForbidden)
}
func (p *CompatibilityProxy) matchesAuthority(authority string) bool {
	host, port, err := net.SplitHostPort(authority)
	if err != nil {
		host = authority
		port = ""
	}
	if port == "" {
		port = strconv.Itoa(int(p.policy.Port))
	}
	return strings.EqualFold(strings.TrimSuffix(host, "."), p.policy.Host) && port == strconv.Itoa(int(p.policy.Port))
}

type bufferedConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c bufferedConn) Read(value []byte) (int, error) { return c.reader.Read(value) }

type tlsConn interface {
	net.Conn
	Handshake() error
}

func tlsServer(connection net.Conn, certificate tlsCertificate, host string) tlsConn {
	return tls.Server(connection, &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{{Certificate: [][]byte{certificate.certificate}, PrivateKey: certificate.key}}, GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
		if strings.EqualFold(strings.TrimSuffix(hello.ServerName, "."), host) {
			return nil, nil
		}
		return nil, errors.New("TLS server name denied")
	}})
}

func prepareCompatibilityRequest(policy contract.HTTPPolicy, marker string, request Request) (Request, error) {
	if marker == "" {
		return Request{}, safeError("marker_invalid", "the compatibility marker is invalid")
	}
	headers := append([]contract.Header(nil), request.Headers...)
	target, err := url.Parse(request.URL)
	if err != nil {
		return Request{}, safeError("url_invalid", "the HTTP URL is invalid")
	}
	matchHeader := func(name, expected string) bool {
		found := false
		output := headers[:0]
		for _, header := range headers {
			if strings.EqualFold(header.Name, name) {
				if found || header.Value != expected {
					return false
				}
				found = true
				continue
			}
			output = append(output, header)
		}
		headers = output
		return found
	}
	switch policy.Injection.Type {
	case contract.HTTPInjectionBearer:
		name := policy.Injection.Header
		if name == "" {
			name = "Authorization"
		}
		if !matchHeader(name, "Bearer "+marker) {
			return Request{}, safeError("marker_denied", "the compatibility request does not contain its credential marker")
		}
	case contract.HTTPInjectionHeader:
		if !matchHeader(policy.Injection.Name, marker) {
			return Request{}, safeError("marker_denied", "the compatibility request does not contain its credential marker")
		}
	case contract.HTTPInjectionBasic:
		value := "Basic " + base64.StdEncoding.EncodeToString([]byte(policy.Injection.Username+":"+marker))
		if !matchHeader("Authorization", value) {
			return Request{}, safeError("marker_denied", "the compatibility request does not contain its credential marker")
		}
	case contract.HTTPInjectionQuery:
		query := target.Query()
		values, found := query[policy.Injection.Name]
		if !found || len(values) != 1 || values[0] != marker {
			return Request{}, safeError("marker_denied", "the compatibility request does not contain its credential marker")
		}
		query.Del(policy.Injection.Name)
		target.RawQuery = query.Encode()
	case contract.HTTPInjectionPath:
		if strings.Count(target.Path, marker) != 1 {
			return Request{}, safeError("marker_denied", "the compatibility request does not contain its credential marker")
		}
		target.Path = strings.Replace(target.Path, marker, policy.Injection.Marker, 1)
		target.RawPath = ""
	case contract.HTTPInjectionJSONPointer:
		body, err := replaceJSONPointerMarker(request.Body, policy.Injection.Pointer, marker)
		if err != nil {
			return Request{}, err
		}
		request.Body = body
	default:
		return Request{}, safeError("policy_invalid", "the compatibility injection is unsupported")
	}
	request.URL, request.Headers = target.String(), headers
	return request, nil
}
