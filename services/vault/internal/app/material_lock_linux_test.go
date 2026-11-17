//go:build linux

package app

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/creack/pty"
)

const (
	launcherReportEnv = "PLAYER_ONE_VAULT_TEST_LAUNCHER_REPORT"
	// What the gateway's sweep runs, on the descriptor it hands the tool: runtime/src/vault/material-lock.ts.
	sweepProbeConflictExit = 75
)

// directoryIsLocked asks the kernel the way the sweep does: take the exclusive lock without waiting.
func directoryIsLocked(t *testing.T, directory string) bool {
	t.Helper()
	handle, err := os.Open(directory)
	if err != nil {
		t.Fatal(err)
	}
	defer handle.Close()
	err = syscall.Flock(int(handle.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if err == nil {
		return false
	}
	if !errors.Is(err, syscall.EWOULDBLOCK) {
		t.Fatalf("flock on the material directory failed in another way: %v", err)
	}
	return true
}

// sweepToolSaysLocked runs the exact command the sweep runs (util-linux flock on an inherited
// descriptor of the directory) and reports whether it found the lock held. The second return is
// false when the tool is not installed, so the test can say it did not run it.
func sweepToolSaysLocked(t *testing.T, directory string) (locked bool, ran bool) {
	t.Helper()
	tool, err := exec.LookPath("flock")
	if err != nil {
		return false, false
	}
	handle, err := os.Open(directory)
	if err != nil {
		t.Fatal(err)
	}
	defer handle.Close()
	command := exec.Command(tool, "-n", "-x", "-E", strconv.Itoa(sweepProbeConflictExit), "3")
	command.ExtraFiles = []*os.File{handle}
	err = command.Run()
	var exitError *exec.ExitError
	switch {
	case err == nil:
		return false, true
	case errors.As(err, &exitError) && exitError.ExitCode() == sweepProbeConflictExit:
		return true, true
	default:
		t.Fatalf("flock tool failed in another way: %v", err)
		return false, false
	}
}

// requireLock fails the test when the helper ran without a lock. The helper does that on a filesystem
// with no flock, but these tests run under t.TempDir, where a missing lock is a regression, not a skip.
func requireLock(t *testing.T, lock *os.File) {
	t.Helper()
	if lock == nil {
		t.Fatal("the helper made its key-file directory without taking a lock on it")
	}
}

func prepareOneKeyFile(t *testing.T) (directory string, lock *os.File, cleanup func()) {
	t.Helper()
	t.Setenv("TMPDIR", t.TempDir())
	environment, lock, cleanup, err := prepareVaultMaterialFiles(
		[]vaultFileBinding{{environment: "CLIENT_KEY", itemID: "item-1"}},
		map[string][]byte{"item-1": []byte("value")},
		nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Dir(strings.TrimPrefix(environment[0], "CLIENT_KEY=")), lock, cleanup
}

func TestMaterialDirectoryStaysLockedUntilCleanup(t *testing.T) {
	directory, lock, cleanup := prepareOneKeyFile(t)
	requireLock(t, lock)
	if !directoryIsLocked(t, directory) {
		t.Fatal("the launcher did not hold a lock on its key-file directory")
	}
	// An open directory of the same path is what the sweep holds: it must be refused, not made to wait.
	if locked, ran := sweepToolSaysLocked(t, directory); ran && !locked {
		t.Fatal("the sweep's flock command found a held directory free")
	}

	other, err := os.Open(directory)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	cleanup()
	if err := syscall.Flock(int(other.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatalf("the lock was still held after cleanup: %v", err)
	}
}

func TestLockingAHeldMaterialDirectoryFailsAtOnce(t *testing.T) {
	directory, lock, cleanup := prepareOneKeyFile(t)
	defer cleanup()
	requireLock(t, lock)
	done := make(chan error, 1)
	go func() {
		again, err := lockMaterialDirectory(directory)
		if again != nil {
			_ = again.Close()
		}
		done <- err
	}()
	select {
	case err := <-done:
		if !errors.Is(err, errMaterialDirectoryHeld) {
			t.Fatalf("a second lock on a held directory returned %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("taking a held lock waited instead of failing")
	}
}

func TestMaterialisedCommandInheritsTheDirectoryLockAsDescriptorThree(t *testing.T) {
	directory, lock, cleanup := prepareOneKeyFile(t)
	defer cleanup()
	requireLock(t, lock)
	script := `[ /proc/$$/fd/3 -ef "$LOCKED_DIRECTORY" ]`
	err := runMaterialisedCommand(
		context.Background(),
		[]string{"sh", "-c", script},
		append(os.Environ(), "LOCKED_DIRECTORY="+directory),
		io.Discard, io.Discard, nil,
		[]*os.File{lock},
	)
	if err != nil {
		t.Fatalf("the command did not get the directory as descriptor 3: %v", err)
	}
}

// The helper process of TestCommandOutlivingAKilledLauncherKeepsTheDirectoryLocked: a launcher
// that makes the key-file directory and runs a long command.
func TestVaultMaterialLauncherProcess(t *testing.T) {
	report := os.Getenv(launcherReportEnv)
	if report == "" {
		t.Skip("runs only as the launcher of the test that kills it")
	}
	// The same function `player-one-vault file` runs once it has the keys.
	script := `dirname "$KEY_FILE" > "$` + launcherReportEnv + `.tmp" && echo $$ >> "$` + launcherReportEnv + `.tmp" && mv "$` + launcherReportEnv + `.tmp" "$` + launcherReportEnv + `" && exec sleep 120`
	_ = runWithMaterialFiles(
		context.Background(),
		[]vaultFileBinding{{environment: "KEY_FILE", itemID: "item-1"}},
		map[string][]byte{"item-1": []byte("test fixture standing in for a key")},
		[]string{"sh", "-c", script},
		io.Discard, io.Discard,
	)
}

func TestCommandOutlivingAKilledLauncherKeepsTheDirectoryLocked(t *testing.T) {
	scratch := t.TempDir()
	report := filepath.Join(scratch, "report")
	launcher := exec.Command(os.Args[0], "-test.run=^TestVaultMaterialLauncherProcess$")
	launcher.Env = append(os.Environ(), "TMPDIR="+scratch, launcherReportEnv+"="+report)
	if err := launcher.Start(); err != nil {
		t.Fatal(err)
	}
	launcherDone := make(chan struct{})
	go func() { _ = launcher.Wait(); close(launcherDone) }()
	t.Cleanup(func() { _ = launcher.Process.Kill(); <-launcherDone })

	var directory string
	var commandPid int
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if content, err := os.ReadFile(report); err == nil {
			lines := strings.Fields(string(content))
			if len(lines) == 2 {
				directory = lines[0]
				commandPid, _ = strconv.Atoi(lines[1])
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if directory == "" || commandPid <= 1 {
		t.Fatal("the launcher never started its command")
	}
	t.Cleanup(func() { _ = syscall.Kill(commandPid, syscall.SIGKILL) })

	if !directoryIsLocked(t, directory) {
		t.Fatal("the launcher did not hold a lock on its key-file directory")
	}

	// The launcher is killed outright: no defer runs, the key file stays, and only the command is left holding the lock.
	if err := launcher.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	<-launcherDone
	if _, err := os.Stat(filepath.Join(directory, "material-1")); err != nil {
		t.Fatalf("the killed launcher's key file is gone: %v", err)
	}
	if !directoryIsLocked(t, directory) {
		t.Fatal("the lock was released when the launcher was killed, while its command still runs")
	}
	if locked, ran := sweepToolSaysLocked(t, directory); ran && !locked {
		t.Fatal("the sweep's flock command found the directory free while the command runs")
	} else if !ran {
		t.Log("flock(1) is not installed here; only the kernel probe ran")
	}

	// The command ends, and the kernel lets the lock go with its last holder.
	if err := syscall.Kill(commandPid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	free := false
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		if !directoryIsLocked(t, directory) {
			free = true
			break
		}
	}
	if !free {
		t.Fatal("the lock was still held after the command ended")
	}
	if locked, ran := sweepToolSaysLocked(t, directory); ran && locked {
		t.Fatal("the sweep's flock command found the directory held after the command ended")
	}
}

func TestPTYChildInheritsTheDirectoryLockAsDescriptorThree(t *testing.T) {
	// runCommandWithPTY needs a terminal on stdin, which a test run has not got; it starts the command with
	// pty.Start after runMaterialisedCommand has set ExtraFiles, so this is the part that could drop it.
	directory, lock, cleanup := prepareOneKeyFile(t)
	defer cleanup()
	requireLock(t, lock)
	command := exec.Command("sh", "-c", `[ /proc/$$/fd/3 -ef "$LOCKED_DIRECTORY" ]`)
	command.Env = append(os.Environ(), "LOCKED_DIRECTORY="+directory)
	command.ExtraFiles = []*os.File{lock}
	terminal, err := pty.Start(command)
	if err != nil {
		t.Fatal(err)
	}
	defer terminal.Close()
	_, _ = io.Copy(io.Discard, terminal)
	if err := command.Wait(); err != nil {
		t.Fatalf("the command on a pseudoterminal did not get the directory as descriptor 3: %v", err)
	}
}

func leftovers(t *testing.T, temporary string) int {
	t.Helper()
	entries, err := os.ReadDir(temporary)
	if err != nil {
		t.Fatal(err)
	}
	return len(entries)
}

func TestLauncherMakesAnotherDirectoryWhenTheSweepHoldsTheFirst(t *testing.T) {
	temporary := t.TempDir()
	t.Setenv("TMPDIR", temporary)
	attempts := 0
	directory, lock, err := makeLockedMaterialDirectory(func(directory string) (*os.File, error) {
		attempts++
		if attempts < 3 {
			return nil, errMaterialDirectoryHeld
		}
		return lockMaterialDirectory(directory)
	})
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if attempts != 3 || leftovers(t, temporary) != 1 {
		t.Fatalf("attempts = %d, directories left = %d; want 3 and only the last", attempts, leftovers(t, temporary))
	}
	if _, err := os.Stat(directory); err != nil {
		t.Fatal(err)
	}
}

func TestLauncherGivesUpWhenEveryDirectoryIsHeldAndLeavesNothing(t *testing.T) {
	temporary := t.TempDir()
	t.Setenv("TMPDIR", temporary)
	_, _, err := makeLockedMaterialDirectory(func(string) (*os.File, error) { return nil, errMaterialDirectoryHeld })
	if !errors.Is(err, errPrepareMaterialFiles) {
		t.Fatalf("error = %v", err)
	}
	if leftovers(t, temporary) != 0 {
		t.Fatal("a directory was left behind")
	}
}

func TestLauncherDoesNotRetryAnotherLockFailure(t *testing.T) {
	temporary := t.TempDir()
	t.Setenv("TMPDIR", temporary)
	attempts := 0
	_, _, err := makeLockedMaterialDirectory(func(string) (*os.File, error) {
		attempts++
		return nil, errors.New("some other failure")
	})
	if !errors.Is(err, errPrepareMaterialFiles) || attempts != 1 || leftovers(t, temporary) != 0 {
		t.Fatalf("error = %v, attempts = %d, directories left = %d", err, attempts, leftovers(t, temporary))
	}
}
