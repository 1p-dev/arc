package opaque

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestBytesRefusesFormattingAndJSON(t *testing.T) {
	secret := "never-print-this-value"
	value := New([]byte(secret))
	defer value.Destroy()
	for _, formatted := range []string{fmt.Sprint(value), fmt.Sprintf("%+v", value), fmt.Sprintf("%#v", value)} {
		if strings.Contains(formatted, secret) || formatted != "[redacted]" {
			t.Fatalf("unsafe opaque formatting: %q", formatted)
		}
	}
	if _, err := json.Marshal(value); err == nil {
		t.Fatal("opaque bytes were JSON encoded")
	}
	value.Destroy()
	if value.Len() != 0 {
		t.Fatal("destroyed bytes retained a visible length")
	}
}
