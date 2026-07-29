package broker

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/httpbroker"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
	"github.com/agency-agent/easy/native/easy-vault/internal/session"
	"github.com/agency-agent/easy/native/easy-vault/internal/wire"
)

const compatibilityCertificateExpiryGrace = time.Minute

type proxyRegistry struct {
	mu   sync.Mutex
	byID map[string][]*httpbroker.CompatibilityProxy
}

func (s *Server) startProxy(capability *opaque.Bytes, runtimeUID uint32) (wire.ProxyEndpoint, error) {
	registration, err := s.sessions.ValidateOpaque(capability, runtimeUID)
	if err != nil || registration.Binding.Policy.Transport != "proxy" {
		return wire.ProxyEndpoint{}, errors.New("vault proxy session is invalid")
	}
	ca, err := httpbroker.NewCertificateAuthority(
		s.config.Now(),
		time.UnixMilli(registration.Session.ExpiresAt).Add(compatibilityCertificateExpiryGrace),
	)
	if err != nil {
		return wire.ProxyEndpoint{}, fmt.Errorf("create compatibility certificate authority: %w", err)
	}
	var capabilityBytes []byte
	if err := capability.Use(func(value []byte) error { capabilityBytes = append([]byte(nil), value...); return nil }); err != nil {
		return wire.ProxyEndpoint{}, errors.New("vault proxy capability is invalid")
	}
	defer clear(capabilityBytes)
	marker := "easy-vault:" + registration.Session.ID
	authorizationCapability := append([]byte(nil), capabilityBytes...)
	proxy, err := httpbroker.StartCompatibilityProxy(httpbroker.CompatibilityConfig{
		Binding: registration.Binding, Marker: marker, Capability: capabilityBytes, Executor: s.config.Executor, CA: ca,
		Cleanup: func() { clear(authorizationCapability) },
		Authorize: func(ctx context.Context) (*opaque.Bytes, error) {
			value := opaque.New(append([]byte(nil), authorizationCapability...))
			defer value.Destroy()
			lease, err := s.sessions.AcquireOpaque(value, runtimeUID)
			if err != nil {
				return nil, err
			}
			defer lease.Release()
			secret, err := s.controls.authorize(ctx, lease, value)
			if err != nil || !lease.StillValid() {
				if secret != nil {
					secret.Destroy()
				}
				return nil, errors.New("vault proxy authorisation failed")
			}
			return secret, nil
		},
	})
	if err != nil {
		clear(authorizationCapability)
		return wire.ProxyEndpoint{}, fmt.Errorf("start compatibility proxy: %w", err)
	}
	s.proxies.mu.Lock()
	s.proxies.byID[registration.Session.ID] = append(s.proxies.byID[registration.Session.ID], proxy)
	s.proxies.mu.Unlock()
	return wire.ProxyEndpoint{URL: proxy.URL(), Marker: marker, CACertPEM: ca.PublicPEM(), EnvAliases: append([]string(nil), registration.Binding.Policy.EnvAliases...)}, nil
}

func (s *Server) closeProxies(sessionID string) {
	s.proxies.mu.Lock()
	proxies := s.proxies.byID[sessionID]
	delete(s.proxies.byID, sessionID)
	s.proxies.mu.Unlock()
	for _, proxy := range proxies {
		_ = proxy.Close()
	}
}

func (s *Server) closeAllProxies() {
	s.proxies.mu.Lock()
	all := s.proxies.byID
	s.proxies.byID = make(map[string][]*httpbroker.CompatibilityProxy)
	s.proxies.mu.Unlock()
	for _, proxies := range all {
		for _, proxy := range proxies {
			_ = proxy.Close()
		}
	}
}

var _ = session.ErrInvalidCapability
