package main

import (
	"context"
	"os"
	"os/signal"

	"github.com/agency-agent/easy/native/easy-vault/internal/app"
	"github.com/agency-agent/easy/native/easy-vault/internal/platformsignal"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), platformsignal.TerminationSignals()...)
	defer stop()
	os.Exit(app.Run(ctx, os.Args[1:], os.Stdout, os.Stderr))
}
