//go:build !linux

package runtimehelper

import (
	"os"
	"os/exec"
)

// Run is a portability fallback. Broker-backed credential use still fails
// closed when peer credentials are unavailable.
func Run(arguments []string) error {
	arguments, err := Parse(arguments)
	if err != nil {
		return err
	}
	command := exec.Command(arguments[0], arguments[1:]...)
	command.Args = append([]string(nil), arguments...)
	command.Stdin = os.Stdin
	command.Stdout = os.Stdout
	command.Stderr = os.Stderr
	command.Env = os.Environ()
	return command.Run()
}
