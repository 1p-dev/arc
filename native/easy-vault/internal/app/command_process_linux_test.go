//go:build linux

package app

import (
	"bytes"
	"errors"
	"io"
	"os/exec"
	"strings"
	"syscall"
	"testing"

	"github.com/agency-agent/easy/native/easy-vault/internal/redact"
	"github.com/creack/pty"
)

func TestPTYChildPreservesTerminalRedactionAndExitStatus(t *testing.T) {
	secret := "test-only-secret-value"
	command := exec.Command("sh", "-c", "test -t 0 && test -t 1 && test -t 2 && printf '%s' \"$TEST_SECRET\"; exit 23")
	command.Env = append(command.Environ(), "TEST_SECRET="+secret)
	terminal, err := pty.Start(command)
	if err != nil {
		t.Fatal(err)
	}
	defer terminal.Close()
	var output bytes.Buffer
	writer := redact.NewWriter(&output, [][]byte{[]byte(secret)})
	defer writer.Destroy()
	_, copyErr := io.Copy(writer, terminal)
	if copyErr != nil && !errors.Is(copyErr, syscall.EIO) {
		t.Fatal(copyErr)
	}
	waitErr := command.Wait()
	if flushErr := writer.Flush(); flushErr != nil {
		t.Fatal(flushErr)
	}
	var exitError *exec.ExitError
	if !errors.As(waitErr, &exitError) || exitError.ExitCode() != 23 {
		t.Fatalf("exit error = %v", waitErr)
	}
	if strings.Contains(output.String(), secret) || !strings.Contains(output.String(), "[REDACTED]") {
		t.Fatalf("PTY output was not redacted: %q", output.String())
	}
}
