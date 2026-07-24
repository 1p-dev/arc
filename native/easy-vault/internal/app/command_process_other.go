//go:build !linux

package app

import (
	"context"
	"io"
	"os"
	"os/exec"
)

func canRunCommandWithPTY(stdout, stderr io.Writer) bool {
	return false
}

func runCommandWithPTY(context.Context, *exec.Cmd, io.Writer, [][]byte) error {
	return nil
}

func signalCommand(process *os.Process, signal os.Signal, _ bool) error {
	return process.Signal(signal)
}
