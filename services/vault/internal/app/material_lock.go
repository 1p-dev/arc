package app

import (
	"errors"
	"os"
	"strconv"
)

var errPrepareMaterialFiles = errors.New("player-one-vault could not prepare private material files")

// errMaterialDirectoryHeld means another open file description already holds the
// directory's lock. A directory this process has just made can only be held by
// the gateway's sweep, which is about to remove it.
var errMaterialDirectoryHeld = errors.New("player-one-vault material directory is locked by another process")

const lockedMaterialDirectoryAttempts = 3

// makeLockedMaterialDirectory makes the private key-file directory and takes its
// lock before anything is written into it, so a key never sits in a directory the
// gateway's sweep could take for free. The directory is named for the launcher's
// pid so the sweep can tell one a killed launcher left behind from one whose
// launcher is still running (runtime/src/vault/material-dirs.ts owns the other
// half). When the lock is already held the sweep got to the new name first and is
// about to remove it, which only happens to a launcher whose pid the gateway
// cannot see, so the launcher makes another directory instead of failing.
func makeLockedMaterialDirectory(lock func(directory string) (*os.File, error)) (string, *os.File, error) {
	for attempt := 0; attempt < lockedMaterialDirectoryAttempts; attempt++ {
		directory, err := os.MkdirTemp("", vaultMaterialsDirectoryPrefix+strconv.Itoa(os.Getpid())+"-")
		if err != nil || os.Chmod(directory, 0o700) != nil {
			if directory != "" {
				_ = os.RemoveAll(directory)
			}
			return "", nil, errPrepareMaterialFiles
		}
		handle, err := lock(directory)
		if err == nil {
			return directory, handle, nil
		}
		_ = os.RemoveAll(directory)
		if !errors.Is(err, errMaterialDirectoryHeld) {
			return "", nil, errPrepareMaterialFiles
		}
	}
	return "", nil, errPrepareMaterialFiles
}
