package platformsignal

import (
	"context"
	"errors"
	"os"
	"os/signal"
	"sync"
)

type signalCause struct {
	signal os.Signal
}

func (cause *signalCause) Error() string {
	return "received " + cause.signal.String()
}

func NotifyContext(parent context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancelCause(parent)
	signals := make(chan os.Signal, 1)
	stopped := make(chan struct{})
	signal.Notify(signals, TerminationSignals()...)
	go func() {
		select {
		case received := <-signals:
			cancel(&signalCause{signal: received})
		case <-stopped:
		case <-parent.Done():
		}
	}()
	var once sync.Once
	return ctx, func() {
		once.Do(func() {
			signal.Stop(signals)
			close(stopped)
			cancel(context.Canceled)
		})
	}
}

func FromContext(ctx context.Context) (os.Signal, bool) {
	var cause *signalCause
	if !errors.As(context.Cause(ctx), &cause) || cause == nil || cause.signal == nil {
		return nil, false
	}
	return cause.signal, true
}
