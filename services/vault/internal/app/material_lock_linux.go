//go:build linux

package app

import (
	"errors"
	"os"
	"syscall"
)

// errMaterialDirectoryHeld means another open file description already holds the
// directory's lock. A directory this process has just made can only be held by
// the gateway's sweep, which is about to remove it.
var errMaterialDirectoryHeld = errors.New("player-one-vault material directory is locked by another process")

// lockMaterialDirectory opens the directory and takes an exclusive flock on it
// without waiting. The lock belongs to the open file description, not to this
// process: the command the launcher starts inherits the descriptor
// (runMaterialisedCommand passes it on), so the lock stays held until every
// process that has it has exited or closed it, including the command of a
// launcher that was killed. The gateway's sweep (runtime/src/vault/material-lock.ts)
// tries the same lock on the same directory and keeps a directory it cannot take.
//
// It returns a nil file and no error when the filesystem has no flock (ENOLCK,
// EOPNOTSUPP and the like): the lock is an extra signal for the sweep, and the
// launcher's pid in the directory name and the sweep's process scan still apply.
func lockMaterialDirectory(directory string) (*os.File, error) {
	handle, err := os.OpenFile(directory, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(handle.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = handle.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, errMaterialDirectoryHeld
		}
		return nil, nil
	}
	return handle, nil
}
