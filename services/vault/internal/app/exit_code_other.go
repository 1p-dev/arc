//go:build !linux

package app

import "os"

func childExitCode(state *os.ProcessState) int {
	if state == nil || state.ExitCode() < 0 {
		return 1
	}
	return state.ExitCode()
}
