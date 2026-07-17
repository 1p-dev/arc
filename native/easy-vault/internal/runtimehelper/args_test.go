package runtimehelper

import (
	"reflect"
	"testing"
)

func TestParsePreservesExactChildArguments(t *testing.T) {
	input := []string{"--", "example", "", "two words", "--flag=value", "quoted'content"}
	want := input[1:]
	got, err := Parse(input)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("argv changed:\nwant %#v\n got %#v", want, got)
	}
	got[0] = "changed"
	if input[1] != "example" {
		t.Fatal("parsed argv aliases dispatcher storage")
	}
}

func TestParseRequiresExecutable(t *testing.T) {
	for _, input := range [][]string{nil, {}, {"--"}, {"--", ""}} {
		if _, err := Parse(input); err == nil {
			t.Fatalf("expected error for %#v", input)
		}
	}
}
