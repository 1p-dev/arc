//go:build !linux

package app

import "os"

// The gateway's sweep, the only reader of this lock, runs on Linux only.
func lockMaterialDirectory(string) (*os.File, error) {
	return nil, nil
}
