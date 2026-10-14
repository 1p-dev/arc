package app

import (
	"bytes"
	"context"
	"strings"
	"testing"
)

func TestDispatcherRejectsMissingOrIncompleteCommands(t *testing.T) {
	for _, arguments := range [][]string{nil, {"helper"}, {"helper", "--"}, {"use"}, {"import"}} {
		var stdout bytes.Buffer
		var stderr bytes.Buffer
		code := Run(context.Background(), arguments, &stdout, &stderr)
		if code == 0 {
			t.Fatalf("expected failure for %#v", arguments)
		}
		if stdout.Len() != 0 || strings.Contains(stderr.String(), "vault-session:") {
			t.Fatalf("unsafe dispatcher output for %#v", arguments)
		}
	}
}

func TestDispatcherTreatsUnknownNamesAsCommands(t *testing.T) {
	var stdout bytes.Buffer
	var stderr bytes.Buffer
	code := Run(context.Background(), []string{"player-one-vault-command-that-does-not-exist"}, &stdout, &stderr)
	if code != 1 || stdout.Len() != 0 || strings.Contains(stderr.String(), usage) {
		t.Fatalf("unexpected command dispatch: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
}
