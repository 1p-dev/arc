//go:build !linux

package platformsignal

import "os"

func TerminationSignals() []os.Signal {
	return []os.Signal{os.Interrupt}
}
