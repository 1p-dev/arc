//go:build linux

package runtimehelper

import (
	"os"
	"os/exec"
	"syscall"
)

// Run replaces the helper process, preserving argv, the working directory,
// streams, PTY, signals and exit status at the kernel boundary.
func Run(arguments []string) error {
	arguments, err := Parse(arguments)
	if err != nil {
		return err
	}
	path, err := exec.LookPath(arguments[0])
	if err != nil {
		return err
	}
	return syscall.Exec(path, arguments, os.Environ())
}
