package redact

import (
	"bytes"
	"io"
	"sort"
)

var replacement = []byte("[REDACTED]")

// Writer removes exact secret byte sequences while preserving streaming
// output. It deliberately makes no claim about transformed or encoded values.
type Writer struct {
	destination io.Writer
	patterns    [][]byte
	pending     []byte
}

func NewWriter(destination io.Writer, values [][]byte) *Writer {
	patterns := make([][]byte, 0, len(values))
	for _, value := range values {
		if len(value) == 0 {
			continue
		}
		duplicate := false
		for _, existing := range patterns {
			if bytes.Equal(existing, value) {
				duplicate = true
				break
			}
		}
		if duplicate {
			continue
		}
		pattern := append([]byte(nil), value...)
		patterns = append(patterns, pattern)
	}
	sort.Slice(patterns, func(left, right int) bool { return len(patterns[left]) > len(patterns[right]) })
	return &Writer{destination: destination, patterns: patterns}
}

func (writer *Writer) Write(value []byte) (int, error) {
	if len(writer.patterns) == 0 {
		return writer.destination.Write(value)
	}
	writer.pending = append(writer.pending, value...)
	if err := writer.drain(false); err != nil {
		return 0, err
	}
	return len(value), nil
}

func (writer *Writer) Flush() error {
	return writer.drain(true)
}

func (writer *Writer) Destroy() {
	clear(writer.pending)
	writer.pending = nil
	for _, pattern := range writer.patterns {
		clear(pattern)
	}
	writer.patterns = nil
}

func (writer *Writer) drain(final bool) error {
	limit := len(writer.pending)
	if !final {
		limit -= writer.pendingPrefixLength()
		if limit == 0 {
			return nil
		}
	}
	consumed := 0
	for consumed < limit {
		matched := false
		for _, pattern := range writer.patterns {
			if bytes.HasPrefix(writer.pending[consumed:], pattern) {
				if _, err := writer.destination.Write(replacement); err != nil {
					return err
				}
				consumed += len(pattern)
				matched = true
				break
			}
		}
		if matched {
			continue
		}
		if _, err := writer.destination.Write(writer.pending[consumed : consumed+1]); err != nil {
			return err
		}
		consumed++
	}
	copy(writer.pending, writer.pending[consumed:])
	clear(writer.pending[len(writer.pending)-consumed:])
	writer.pending = writer.pending[:len(writer.pending)-consumed]
	return nil
}

func (writer *Writer) pendingPrefixLength() int {
	longest := 0
	for _, pattern := range writer.patterns {
		maximum := min(len(writer.pending), len(pattern)-1)
		for length := maximum; length > longest; length-- {
			if bytes.Equal(writer.pending[len(writer.pending)-length:], pattern[:length]) {
				longest = length
				break
			}
		}
	}
	return longest
}
