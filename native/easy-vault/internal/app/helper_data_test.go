package app

import (
	"bytes"
	"errors"
	"os"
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
