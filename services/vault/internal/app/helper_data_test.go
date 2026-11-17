package app

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"testing"
)

func TestCapabilityInputIsExactOpaqueAndBounded(t *testing.T) {
	input := []byte("opaque-capability-with-newline\n")
	capability, err := readCapabilityBytes(bytes.NewReader(input))
	if err != nil {
		t.Fatal(err)
	}
	defer capability.Destroy()
	if capability.Len() != len(input) {
		t.Fatal("capability input was trimmed or changed")
	}
	if err := capability.Use(func(value []byte) error {
		if !bytes.Equal(value, input) {
			return errors.New("capability bytes changed")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	for _, length := range []int{15, 1025} {
		value := bytes.Repeat([]byte{'x'}, length)
		if result, err := readCapabilityBytes(bytes.NewReader(value)); !errors.Is(err, errCapabilityInput) {
			if result != nil {
				result.Destroy()
			}
			t.Fatalf("accepted capability length %d: %v", length, err)
		}
	}
}

func TestHeaderFlagsPreserveValuesWithoutAcceptingMissingNames(t *testing.T) {
	var headers headerFlags
	if err := headers.Set("X-Test: two words "); err != nil {
		t.Fatal(err)
	}
	if len(headers) != 1 || headers[0].Name != "X-Test" || headers[0].Value != "two words " {
		t.Fatalf("header changed: %#v", headers)
	}
	if err := headers.Set("missing-separator"); !errors.Is(err, errHelperOptions) {
		t.Fatalf("invalid header accepted: %v", err)
	}
}

func TestReadCapabilityUsesAndClearsPreparedEnvironment(t *testing.T) {
	value := "vault-session:prepared-environment-capability"
	t.Setenv(capabilityEnv, value)
	capability, err := readCapability(99)
	if err != nil {
		t.Fatalf("read prepared capability: %v", err)
	}
	defer capability.Destroy()
	if _, exists := os.LookupEnv(capabilityEnv); exists {
		t.Fatal("prepared capability remained in the helper environment")
	}
	if err := capability.Use(func(bytes []byte) error {
		if string(bytes) != value {
			t.Fatal("prepared capability changed")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestHelperUseRejectsAnotherBinding(t *testing.T) {
	t.Setenv(bindingEnv, "binding-1")
	if err := runHelperUse([]string{"binding-2", "--", "true"}); !errors.Is(err, errBindingInput) {
		t.Fatalf("unexpected binding result: %v", err)
	}
}

func TestCommandReferenceDiscoveryAndReplacement(t *testing.T) {
	bareItemID := "11111111-1111-4111-8111-111111111111"
	arguments := []string{
		"tool",
		"--password=vault:{item-1}",
		"vault:{item-2}",
		"again:vault:{item-1}",
		"--token=vault:" + bareItemID,
	}
	if got := commandVaultRefs(arguments[1:]); len(got) != 3 || got[0] != "item-1" || got[1] != "item-2" || got[2] != bareItemID {
		t.Fatalf("references = %#v", got)
	}
	materials := map[string][]byte{
		"item-1":   []byte("secret-one"),
		"item-2":   []byte("secret-two"),
		bareItemID: []byte("secret-three"),
	}
	if got, want := replaceCommandRefs(arguments[1], materials), "--password=secret-one"; got != want {
		t.Fatalf("replacement = %q, want %q", got, want)
	}
	if got, want := replaceCommandRefs(arguments[2], materials), "secret-two"; got != want {
		t.Fatalf("replacement = %q, want %q", got, want)
	}
	if got, want := replaceCommandRefs(arguments[4], materials), "--token=secret-three"; got != want {
		t.Fatalf("replacement = %q, want %q", got, want)
	}
	if got := commandVaultRefs([]string{"vault:" + bareItemID + "-suffix"}); len(got) != 0 {
		t.Fatalf("accepted a partial bare reference: %#v", got)
	}
}

func TestStripEnvCommandSeparatorAfterAssignments(t *testing.T) {
	arguments := stripEnvCommandSeparator([]string{
		"env",
		"CLIENT_KEY=vault:{item-1}",
		"CLIENT_SECRET=vault:{item-2}",
		"--",
		"client",
		"--",
		"--verbose",
	})
	expected := []string{
		"env",
		"CLIENT_KEY=vault:{item-1}",
		"CLIENT_SECRET=vault:{item-2}",
		"client",
		"--",
		"--verbose",
	}
	if !slices.Equal(arguments, expected) {
		t.Fatalf("env command = %#v", arguments)
	}

	for _, unchanged := range [][]string{
		{"env", "--", "CLIENT_KEY=vault:{item-1}", "client"},
		{"env", "CLIENT_KEY=vault:{item-1}", "--"},
		{"env", "CLIENT_KEY=vault:{item-1}", "client", "--verbose"},
		{"env", "INVALID-NAME=vault:{item-1}", "--", "client"},
		{"client", "CLIENT_KEY=vault:{item-1}", "--", "child"},
	} {
		got := stripEnvCommandSeparator(append([]string(nil), unchanged...))
		if !slices.Equal(got, unchanged) {
			t.Fatalf("changed command %#v to %#v", unchanged, got)
		}
	}
}

func TestReadRefCapabilitiesClearsPreparedEnvironment(t *testing.T) {
	t.Setenv(refCapabilitiesEnv, `{"item-1":"opaque-command-capability"}`)
	capabilities, err := readRefCapabilities()
	if err != nil {
		t.Fatal(err)
	}
	if capabilities["item-1"] != "opaque-command-capability" {
		t.Fatalf("capabilities = %#v", capabilities)
	}
	if _, found := os.LookupEnv(refCapabilitiesEnv); found {
		t.Fatal("prepared reference capabilities remained in the helper environment")
	}
}

func TestParseVaultFileCommand(t *testing.T) {
	bareItemID := "11111111-1111-4111-8111-111111111111"
	bindings, command, err := parseVaultFileCommand([]string{
		"CLIENT_KEY=vault:{item-1}",
		"CLIENT_CERT=vault:" + bareItemID,
		"--",
		"client",
		"--key",
		"$CLIENT_KEY",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(bindings) != 2 || bindings[0].environment != "CLIENT_KEY" || bindings[0].itemID != "item-1" ||
		bindings[1].environment != "CLIENT_CERT" || bindings[1].itemID != bareItemID {
		t.Fatalf("bindings = %#v", bindings)
	}
	if len(command) != 3 || command[0] != "client" || command[2] != "$CLIENT_KEY" {
		t.Fatalf("command = %#v", command)
	}

	invalid := [][]string{
		{"--", "client"},
		{"CLIENT_KEY=not-a-reference", "--", "client"},
		{"1CLIENT_KEY=vault:{item-1}", "--", "client"},
		{"CLIENT_KEY=vault:{item-1}", "CLIENT_KEY=vault:{item-2}", "--", "client"},
		{"CLIENT_KEY=vault:{item-1}"},
	}
	for _, arguments := range invalid {
		if _, _, err := parseVaultFileCommand(arguments); err == nil {
			t.Fatalf("accepted invalid file command: %#v", arguments)
		}
	}
}

func TestPrepareVaultMaterialFilesUsesPrivateExactFilesAndCleansUp(t *testing.T) {
	bindings := []vaultFileBinding{
		{environment: "CLIENT_KEY", itemID: "item-1"},
		{environment: "CLIENT_KEY_ALIAS", itemID: "item-1"},
		{environment: "CLIENT_CERT", itemID: "item-2"},
	}
	materials := map[string][]byte{
		"item-1": {0, 1, 2, 3},
		"item-2": []byte("certificate\nvalue\n"),
	}
	environment, _, cleanup, err := prepareVaultMaterialFiles(bindings, materials, []string{"PATH=/bin", "CLIENT_KEY=old"})
	if err != nil {
		t.Fatal(err)
	}
	paths := make(map[string]string)
	for _, entry := range environment {
		for _, name := range []string{"CLIENT_KEY", "CLIENT_KEY_ALIAS", "CLIENT_CERT"} {
			prefix := name + "="
			if len(entry) >= len(prefix) && entry[:len(prefix)] == prefix {
				paths[name] = entry[len(prefix):]
			}
		}
	}
	if paths["CLIENT_KEY"] == "" || paths["CLIENT_KEY"] != paths["CLIENT_KEY_ALIAS"] || paths["CLIENT_CERT"] == paths["CLIENT_KEY"] {
		t.Fatalf("material paths = %#v", paths)
	}
	if value, err := os.ReadFile(paths["CLIENT_KEY"]); err != nil || !bytes.Equal(value, materials["item-1"]) {
		t.Fatalf("key material changed: %v", err)
	}
	if value, err := os.ReadFile(paths["CLIENT_CERT"]); err != nil || !bytes.Equal(value, materials["item-2"]) {
		t.Fatalf("certificate material changed: %v", err)
	}
	if runtime.GOOS != "windows" {
		for _, path := range []string{paths["CLIENT_KEY"], paths["CLIENT_CERT"]} {
			info, statErr := os.Stat(path)
			if statErr != nil {
				t.Fatal(statErr)
			}
			if info.Mode().Perm() != 0o600 {
				t.Fatalf("material file permissions = %v", info.Mode().Perm())
			}
		}
		info, statErr := os.Stat(filepath.Dir(paths["CLIENT_KEY"]))
		if statErr != nil {
			t.Fatal(statErr)
		}
		if info.Mode().Perm() != 0o700 {
			t.Fatalf("material directory permissions = %v", info.Mode().Perm())
		}
	}
	directory := filepath.Dir(paths["CLIENT_KEY"])
	cleanup()
	if _, err := os.Stat(directory); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("material directory remained after cleanup: %v", err)
	}
}

// The gateway's sweep (runtime/src/vault/material-dirs.ts) reads the launcher's
// pid out of this name to decide whether the directory is still in use.
func TestPrepareVaultMaterialFilesNamesTheDirectoryAfterItsLauncher(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("os.TempDir ignores TMPDIR on Windows, and the helper runs on Linux")
	}
	temporary := t.TempDir()
	t.Setenv("TMPDIR", temporary)
	environment, _, cleanup, err := prepareVaultMaterialFiles(
		[]vaultFileBinding{{environment: "CLIENT_KEY", itemID: "item-1"}},
		map[string][]byte{"item-1": []byte("value")},
		nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	if len(environment) != 1 {
		t.Fatalf("environment = %#v", environment)
	}
	directory := filepath.Dir(environment[0][len("CLIENT_KEY="):])
	if filepath.Dir(directory) != temporary {
		t.Fatalf("material directory %q is not directly under TMPDIR", directory)
	}
	pattern := regexp.MustCompile(`^\.player-one-vault-materials-` + strconv.Itoa(os.Getpid()) + `-[0-9]+$`)
	if !pattern.MatchString(filepath.Base(directory)) {
		t.Fatalf("material directory name = %q", filepath.Base(directory))
	}
}
