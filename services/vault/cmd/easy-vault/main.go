package main

import (
	"context"
	"os"

	"github.com/1p-dev/1p/services/vault/internal/app"
	"github.com/1p-dev/1p/services/vault/internal/platformsignal"
)

func main() {
	ctx, stop := platformsignal.NotifyContext(context.Background())
	defer stop()
	os.Exit(app.Run(ctx, os.Args[1:], os.Stdout, os.Stderr))
}
