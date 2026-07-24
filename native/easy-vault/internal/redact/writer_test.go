package redact

import (
	"bytes"
	"testing"
)

func TestWriterRedactsSecretsAcrossChunkBoundaries(t *testing.T) {
	var output bytes.Buffer
	writer := NewWriter(&output, [][]byte{[]byte("long-secret-value"), []byte("secret")})
	defer writer.Destroy()
	for _, chunk := range []string{"before long-", "secret", "-value and sec", "ret after"} {
		if _, err := writer.Write([]byte(chunk)); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Flush(); err != nil {
		t.Fatal(err)
	}
	if got, want := output.String(), "before [REDACTED] and [REDACTED] after"; got != want {
		t.Fatalf("redacted output = %q, want %q", got, want)
	}
}

func TestWriterDoesNotDelayUnrelatedInteractiveOutput(t *testing.T) {
	var output bytes.Buffer
	writer := NewWriter(&output, [][]byte{[]byte("a-very-long-secret")})
	defer writer.Destroy()
	if _, err := writer.Write([]byte("Password: ")); err != nil {
		t.Fatal(err)
	}
	if got, want := output.String(), "Password: "; got != want {
		t.Fatalf("interactive output = %q, want %q", got, want)
	}
	if _, err := writer.Write([]byte("a-very-")); err != nil {
		t.Fatal(err)
	}
	if got, want := output.String(), "Password: "; got != want {
		t.Fatalf("secret prefix was emitted: %q", got)
	}
	if _, err := writer.Write([]byte("long-secret")); err != nil {
		t.Fatal(err)
	}
	if got, want := output.String(), "Password: [REDACTED]"; got != want {
		t.Fatalf("redacted output = %q, want %q", got, want)
	}
}
