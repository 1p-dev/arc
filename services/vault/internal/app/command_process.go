package app

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"time"

	"github.com/1p-dev/1p/services/vault/internal/platformsignal"
	"github.com/1p-dev/1p/services/vault/internal/redact"
)

func runMaterialisedCommand(
	ctx context.Context,
	arguments, environment []string,
	stdout, stderr io.Writer,
	patterns [][]byte,
	inherited []*os.File,
) error {
	command := exec.Command(arguments[0], arguments[1:]...)
	command.Args = append([]string(nil), arguments...)
	command.Env = append([]string(nil), environment...)
	// Descriptors 3 and up in the command, shared with this process (the same open file
	// descriptions, so a lock on one outlives this process while the command runs). Set
	// before the PTY branch, which starts the command the same way.
	command.ExtraFiles = inherited
	if canRunCommandWithPTY(stdout, stderr) {
		return runCommandWithPTY(ctx, command, stdout, patterns)
	}

	redactedStdout := redact.NewWriter(stdout, patterns)
	redactedStderr := redact.NewWriter(stderr, patterns)
	defer redactedStdout.Destroy()
	defer redactedStderr.Destroy()
	command.Stdin = os.Stdin
	command.Stdout = redactedStdout
	command.Stderr = redactedStderr
	runErr := startAndWaitCommand(ctx, command, false)
	stdoutErr := redactedStdout.Flush()
	stderrErr := redactedStderr.Flush()
	if runErr != nil {
		return runErr
	}
	if stdoutErr != nil {
		return stdoutErr
	}
	return stderrErr
}

func startAndWaitCommand(ctx context.Context, command *exec.Cmd, processGroup bool) error {
	if err := command.Start(); err != nil {
		return errors.New("player-one-vault could not start the command")
	}
	return waitStartedCommand(ctx, command, processGroup)
}

func waitStartedCommand(ctx context.Context, command *exec.Cmd, processGroup bool) error {
	waited := make(chan error, 1)
	go func() { waited <- command.Wait() }()
	select {
	case runErr := <-waited:
		return runErr
	case <-ctx.Done():
		signal, found := platformsignal.FromContext(ctx)
		if !found {
			signal = os.Kill
		}
		_ = signalCommand(command.Process, signal, processGroup)
		select {
		case runErr := <-waited:
			return runErr
		case <-time.After(5 * time.Second):
			_ = signalCommand(command.Process, os.Kill, processGroup)
			return <-waited
		}
	}
}
