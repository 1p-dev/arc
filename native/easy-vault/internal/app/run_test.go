package app

import (
	"bytes"
	"context"
	"strings"
	"testing"
)

func TestDispatcherRejectsUnknownAndMissingCommands(t *testing.T) {
	for _, arguments := range [][]string{nil, {"unknown"}, {"helper"}, {"helper", "--"}, {"use"}} {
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
