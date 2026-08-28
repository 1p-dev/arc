package main

import (
	"context"
	"os"

	"github.com/agency-agent/easy/native/easy-vault/internal/app"
	"github.com/agency-agent/easy/native/easy-vault/internal/platformsignal"
)

func main() {
	ctx, stop := platformsignal.NotifyContext(context.Background())
	defer stop()
	os.Exit(app.Run(ctx, os.Args[1:], os.Stdout, os.Stderr))
}
