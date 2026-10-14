package app

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
)

const syntheticImportMaterial = "synthetic-import-material-123" // secret-scan-ok: synthetic test value
const syntheticImportItemID = "11111111-1111-4111-8111-111111111111"
const syntheticImportCapability = "agent-import:0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg" // secret-scan-ok: synthetic one-use capability

func TestVaultImportSourceProcess(t *testing.T) {
	if os.Getenv("GO_WANT_VAULT_IMPORT_SOURCE") != "1" {
		return
	}
	if os.Getenv(vaultImportURLEnv) != "" || os.Getenv(vaultImportCapabilityEnv) != "" {
		os.Exit(41)
	}
	_, _ = io.WriteString(os.Stdout, syntheticImportMaterial)
	_, _ = io.WriteString(os.Stderr, "suppressed-"+syntheticImportMaterial)
	if diagnostic := os.Getenv("GO_VAULT_IMPORT_SOURCE_STDERR"); diagnostic != "" {
		_, _ = io.WriteString(os.Stderr, "\n"+diagnostic+"\n")
	}
	if os.Getenv("GO_VAULT_IMPORT_SOURCE_FAIL") == "1" {
		os.Exit(7)
	}
	os.Exit(0)
}

func TestAgentVaultImportStoresExactOutputAndReturnsOnlyReceipt(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		calls.Add(1)
		if request.Method != http.MethodPut || request.URL.Path != vaultImportPath {
			t.Errorf("unexpected request %s %s", request.Method, request.URL.Path)
		}
		if request.Header.Get("X-Player-One-Vault-Import-Capability") != syntheticImportCapability {
			t.Error("missing import capability")
		}
		if request.Header.Get("X-Player-One-Vault-Runtime-Identity") != "uid:22001" {
			t.Error("missing runtime identity")
		}
		body, err := io.ReadAll(request.Body)
		if err != nil || string(body) != syntheticImportMaterial {
			t.Errorf("unexpected import body")
		}
		clear(body)
		writer.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(writer, `{"ok":true,"ref":{"source":"vault","provider":"player-one","id":"`+syntheticImportItemID+`"},"commandRef":"vault:{`+syntheticImportItemID+`}"}`)
	}))
	defer server.Close()

	t.Setenv(vaultImportURLEnv, server.URL+vaultImportPath)
	t.Setenv(vaultImportCapabilityEnv, syntheticImportCapability)
	t.Setenv("GO_WANT_VAULT_IMPORT_SOURCE", "1")
	var stdout bytes.Buffer
	err := runAgentVaultImportWithUID(
		context.Background(),
		[]string{"--", os.Args[0], "-test.run=TestVaultImportSourceProcess"},
		strings.NewReader(""),
		&stdout,
		func() (uint32, error) { return 22001, nil },
	)
	if err != nil {
		t.Fatalf("import failed: %v", err)
	}
	if calls.Load() != 1 || strings.Contains(stdout.String(), syntheticImportMaterial) || strings.Contains(stdout.String(), "suppressed-") {
		t.Fatalf("unsafe import result: calls=%d output=%q", calls.Load(), stdout.String())
	}
	var receipt vaultImportReceipt
	if json.Unmarshal(stdout.Bytes(), &receipt) != nil || receipt.CommandRef != "vault:{"+syntheticImportItemID+"}" {
		t.Fatalf("unexpected receipt: %q", stdout.String())
	}
}

func TestAgentVaultImportSuppressesFailedSourceOutput(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		calls.Add(1)
	}))
	defer server.Close()

	t.Setenv(vaultImportURLEnv, server.URL+vaultImportPath)
	t.Setenv(vaultImportCapabilityEnv, syntheticImportCapability)
	t.Setenv("GO_WANT_VAULT_IMPORT_SOURCE", "1")
	t.Setenv("GO_VAULT_IMPORT_SOURCE_FAIL", "1")
	var stdout bytes.Buffer
	err := runAgentVaultImportWithUID(
		context.Background(),
		[]string{os.Args[0], "-test.run=TestVaultImportSourceProcess"},
		strings.NewReader(""),
		&stdout,
		func() (uint32, error) { return 22001, nil },
	)
	if err == nil || !strings.Contains(err.Error(), "source command failed") {
		t.Fatalf("unexpected error: %v", err)
	}
	if calls.Load() != 0 || stdout.Len() != 0 || strings.Contains(err.Error(), syntheticImportMaterial) {
		t.Fatalf("failed source leaked output or reached gateway")
	}
}


func TestAgentVaultImportNamesTheCauseWithoutTheMaterial(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		calls.Add(1)
	}))
	defer server.Close()

	t.Setenv(vaultImportURLEnv, server.URL+vaultImportPath)
	t.Setenv(vaultImportCapabilityEnv, syntheticImportCapability)
	t.Setenv("GO_WANT_VAULT_IMPORT_SOURCE", "1")
	t.Setenv("GO_VAULT_IMPORT_SOURCE_FAIL", "1")
	t.Setenv("GO_VAULT_IMPORT_SOURCE_STDERR", "cat: /etc/example-secret: Permission denied")
	var stdout bytes.Buffer
	err := runAgentVaultImportWithUID(
		context.Background(),
		[]string{os.Args[0], "-test.run=TestVaultImportSourceProcess"},
		strings.NewReader(""),
		&stdout,
		func() (uint32, error) { return 22001, nil },
	)
	if err == nil {
		t.Fatalf("expected the failed source to error")
	}
	message := err.Error()
	if !strings.Contains(message, "source command failed") || !strings.Contains(message, "exit status 7") {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(message, "Permission denied") {
		t.Fatalf("stderr cause missing from the error: %v", err)
	}
	if strings.Contains(message, syntheticImportMaterial) || !strings.Contains(message, "suppressed-[REDACTED]") {
		t.Fatalf("material leaked or was not redacted: %v", err)
	}
	if calls.Load() != 0 {
		t.Fatalf("failed source reached the gateway")
	}
}

func TestTailBufferKeepsTheLastBytes(t *testing.T) {
	tail := &tailBuffer{limit: 8}
	_, _ = tail.Write([]byte("abcdefgh"))
	_, _ = tail.Write([]byte("ij"))
	if string(tail.data) != "cdefghij" || !tail.dropped {
		t.Fatalf("unexpected tail %q dropped=%v", tail.data, tail.dropped)
	}
	_, _ = tail.Write([]byte("0123456789ABCDEF"))
	if string(tail.data) != "89ABCDEF" {
		t.Fatalf("unexpected tail after a large write %q", tail.data)
	}
	if describeImportStderr(tail, nil) != "; stderr: ...89ABCDEF" {
		t.Fatalf("unexpected description %q", describeImportStderr(tail, nil))
	}
	tail.Destroy()
	if describeImportStderr(tail, nil) != "" {
		t.Fatalf("destroyed tail still describes")
	}
}
func TestAgentVaultImportRejectsUntrustedEndpointBeforeSourceRuns(t *testing.T) {
	t.Setenv(vaultImportURLEnv, "https://example.test/__jobs__/vault/import")
	t.Setenv(vaultImportCapabilityEnv, syntheticImportCapability)
	var stdout bytes.Buffer
	err := runAgentVaultImportWithUID(
		context.Background(),
		[]string{os.Args[0], "-test.run=TestVaultImportSourceProcess"},
		strings.NewReader(""),
		&stdout,
		func() (uint32, error) { return 22001, nil },
	)
	if err == nil || !strings.Contains(err.Error(), "endpoint is invalid") || stdout.Len() != 0 {
		t.Fatalf("unexpected endpoint result: error=%v output=%q", err, stdout.String())
	}
}

func TestAgentVaultImportRejectsInvalidReceipt(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		_, _ = fmt.Fprint(writer, `{"ok":true,"ref":{"source":"vault","provider":"player-one","id":"`+syntheticImportItemID+`"},"commandRef":"wrong"}`)
	}))
	defer server.Close()

	t.Setenv(vaultImportURLEnv, server.URL+vaultImportPath)
	t.Setenv(vaultImportCapabilityEnv, syntheticImportCapability)
	t.Setenv("GO_WANT_VAULT_IMPORT_SOURCE", "1")
	var stdout bytes.Buffer
	err := runAgentVaultImportWithUID(
		context.Background(),
		[]string{os.Args[0], "-test.run=TestVaultImportSourceProcess"},
		strings.NewReader(""),
		&stdout,
		func() (uint32, error) { return 22001, nil },
	)
	if err == nil || !strings.Contains(err.Error(), "invalid receipt") || stdout.Len() != 0 {
		t.Fatalf("unexpected receipt result: error=%v output=%q", err, stdout.String())
	}
}
