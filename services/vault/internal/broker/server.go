package broker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sync"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/hardening"
	"github.com/agency-agent/easy/native/easy-vault/internal/httpbroker"
	"github.com/agency-agent/easy/native/easy-vault/internal/peer"
	"github.com/agency-agent/easy/native/easy-vault/internal/protocol"
	"github.com/agency-agent/easy/native/easy-vault/internal/session"
)

const (
	controlHandshakeTimeout  = 5 * time.Second
	maximumAuthorizationTime = 2 * time.Minute
	maximumDataConnections   = 4096
	defaultDataConnections   = 128
)

type Config struct {
	ControlSocket        string
	DataSocket           string
	ControlUIDs          map[uint32]struct{}
	PeerSource           peer.Source
	ProtocolLimits       protocol.Limits
	AuthorizationTimeout time.Duration
	MaxDataConnections   int
	Executor             *httpbroker.Executor
	Now                  func() time.Time
	// Log receives the broker's session lifecycle records, one line when a
	// session opens and one when it closes. The daemon passes its stderr so
	// that systemd captures them into the journal.
	Log io.Writer
}

type Server struct {
	config    Config
	sessions  *session.Store
	controls  controlHub
	dataSlots chan struct{}
	startedAt int64
	proxies   proxyRegistry
}

func New(config Config) (*Server, error) {
	if config.ControlSocket == "" || config.DataSocket == "" || config.ControlSocket == config.DataSocket {
		return nil, errors.New("broker requires distinct control and data socket paths")
	}
	if len(config.ControlUIDs) == 0 {
		return nil, errors.New("broker requires at least one control UID")
	}
	if _, acceptsRoot := config.ControlUIDs[0]; acceptsRoot {
		return nil, errors.New("broker control socket cannot accept root")
	}
	if config.PeerSource == nil {
		config.PeerSource = peer.FromConn
	}
	if config.AuthorizationTimeout <= 0 {
		config.AuthorizationTimeout = 10 * time.Second
	}
	if config.AuthorizationTimeout > maximumAuthorizationTime {
		return nil, errors.New("broker authorisation timeout exceeds its limit")
	}
	if config.MaxDataConnections == 0 {
		config.MaxDataConnections = defaultDataConnections
	}
	if config.MaxDataConnections < 1 || config.MaxDataConnections > maximumDataConnections {
		return nil, errors.New("broker data connection limit is invalid")
	}
	if config.Executor == nil {
		config.Executor = httpbroker.NewExecutor(httpbroker.Config{})
	}
	if config.Now == nil {
		config.Now = time.Now
	}
	return &Server{
		config:    config,
		sessions:  session.NewStore(session.Options{Now: config.Now, Log: config.Log}),
		dataSlots: make(chan struct{}, config.MaxDataConnections),
		startedAt: config.Now().UnixMilli(),
		proxies:   proxyRegistry{byID: make(map[string][]*httpbroker.CompatibilityProxy)},
	}, nil
}

func (s *Server) Serve(ctx context.Context) error {
	defer s.closeAllProxies()
	if err := hardening.Apply(); err != nil {
		return fmt.Errorf("apply broker process hardening: %w", err)
	}
	controlListener, err := listenUnix(s.config.ControlSocket, 0o660)
	if err != nil {
		return fmt.Errorf("listen on control socket: %w", err)
	}
	defer controlListener.Close()
	dataListener, err := listenUnix(s.config.DataSocket, 0o660)
	if err != nil {
		return fmt.Errorf("listen on data socket: %w", err)
	}
	defer dataListener.Close()

	errCh := make(chan error, 2)
	var handlers sync.WaitGroup
	go s.accept(ctx, controlListener, s.handleControl, nil, &handlers, errCh)
	go s.accept(ctx, dataListener, s.handleData, s.dataSlots, &handlers, errCh)

	select {
	case <-ctx.Done():
		_ = controlListener.Close()
		_ = dataListener.Close()
		handlers.Wait()
		return nil
	case err := <-errCh:
		_ = controlListener.Close()
		_ = dataListener.Close()
		handlers.Wait()
		return err
	}
}

func (s *Server) accept(
	ctx context.Context,
	listener *net.UnixListener,
	handler func(context.Context, net.Conn),
	slots chan struct{},
	handlers *sync.WaitGroup,
	errCh chan<- error,
) {
	for {
		connection, err := listener.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return
			}
			select {
			case errCh <- err:
			default:
			}
			return
		}
		if slots != nil {
			select {
			case slots <- struct{}{}:
			default:
				_ = connection.Close()
				continue
			}
		}
		handlers.Add(1)
		go func() {
			defer handlers.Done()
			if slots != nil {
				defer func() { <-slots }()
			}
			defer connection.Close()
			done := make(chan struct{})
			go func() {
				select {
				case <-ctx.Done():
					_ = connection.Close()
				case <-done:
				}
			}()
			handler(ctx, connection)
			close(done)
		}()
	}
}

func listenUnix(path string, mode os.FileMode) (*net.UnixListener, error) {
	if _, err := os.Lstat(path); err == nil {
		return nil, errors.New("socket path already exists")
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	address, err := net.ResolveUnixAddr("unix", path)
	if err != nil {
		return nil, err
	}
	listener, err := net.ListenUnix("unix", address)
	if err != nil {
		return nil, err
	}
	listener.SetUnlinkOnClose(true)
	if err := os.Chmod(path, mode); err != nil {
		_ = listener.Close()
		return nil, err
	}
	return listener, nil
}
