//go:build linux

package app

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"syscall"
	"time"

	"github.com/1p-dev/1p/services/vault/internal/redact"
	"github.com/creack/pty"
	"golang.org/x/term"
)

func canRunCommandWithPTY(stdout, stderr io.Writer) bool {
	stdoutFile, stdoutOK := stdout.(*os.File)
	stderrFile, stderrOK := stderr.(*os.File)
	return stdoutOK && stderrOK && term.IsTerminal(int(os.Stdin.Fd())) &&
		term.IsTerminal(int(stdoutFile.Fd())) && term.IsTerminal(int(stderrFile.Fd()))
}

func runCommandWithPTY(ctx context.Context, command *exec.Cmd, stdout io.Writer, patterns [][]byte) error {
	redactedOutput := redact.NewWriter(stdout, patterns)
	defer redactedOutput.Destroy()

	previousState, err := term.MakeRaw(int(os.Stdin.Fd()))
	if err != nil {
		return errors.New("player-one-vault could not prepare the terminal")
	}
	defer term.Restore(int(os.Stdin.Fd()), previousState)

	terminal, err := pty.Start(command)
	if err != nil {
		return errors.New("player-one-vault could not start the command")
	}
	defer terminal.Close()
	_ = pty.InheritSize(os.Stdin, terminal)

	resizes := make(chan os.Signal, 1)
	signal.Notify(resizes, syscall.SIGWINCH)
	defer signal.Stop(resizes)
	done := make(chan struct{})
	defer close(done)
	go func() {
		for {
			select {
			case <-resizes:
				_ = pty.InheritSize(os.Stdin, terminal)
			case <-done:
				return
			}
		}
	}()
	go func() { _, _ = io.Copy(terminal, os.Stdin) }()

	outputDone := make(chan error, 1)
	go func() {
		_, copyErr := io.Copy(redactedOutput, terminal)
		if errors.Is(copyErr, syscall.EIO) {
			copyErr = nil
		}
		outputDone <- copyErr
	}()
	runErr := waitStartedCommand(ctx, command, true)
	var outputErr error
	select {
	case outputErr = <-outputDone:
	case <-time.After(time.Second):
		_ = terminal.Close()
		outputErr = <-outputDone
	}
	flushErr := redactedOutput.Flush()
	if runErr != nil {
		return runErr
	}
	if outputErr != nil {
		return outputErr
	}
	return flushErr
}

func signalCommand(process *os.Process, signal os.Signal, processGroup bool) error {
	if !processGroup {
		return process.Signal(signal)
	}
	systemSignal, ok := signal.(syscall.Signal)
	if !ok {
		return process.Signal(signal)
	}
	return syscall.Kill(-process.Pid, systemSignal)
}
