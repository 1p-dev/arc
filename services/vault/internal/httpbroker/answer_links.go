package httpbroker

import (
	"bytes"
	"encoding/json"
	"strings"

	"github.com/1p-dev/1p/services/vault/internal/contract"
)

// tokenFreeLinkLeftOutJSON matches LEFT_OUT in runtime/src/connections/answer-links.ts
// so both `connections request` and the Vault HTTP broker replace pre-signed
// download and thumbnail links with the same marker.
var tokenFreeLinkLeftOutJSON = []byte(`"[left out: a link that opens it with no sign-in]"`)

func tokenFreeLinkKeys(rules []contract.HTTPTokenFreeLinkRule, requestPaths ...string) []string {
	if len(rules) == 0 {
		return nil
	}
	lowerPaths := make([]string, 0, len(requestPaths))
	for _, requestPath := range requestPaths {
		if requestPath != "" {
			lowerPaths = append(lowerPaths, strings.ToLower(requestPath))
		}
	}
	var keys []string
	seen := make(map[string]struct{})
	for _, rule := range rules {
		if rule.OnPathsWith != "" {
			needle := strings.ToLower(rule.OnPathsWith)
			matched := false
			for _, lowerPath := range lowerPaths {
				if strings.Contains(lowerPath, needle) {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}
		}
		for _, key := range rule.Keys {
			if _, exists := seen[key]; exists {
				continue
			}
			seen[key] = struct{}{}
			keys = append(keys, key)
		}
	}
	return keys
}

func shouldStripTokenFreeLinks(contentType string) bool {
	media := strings.ToLower(strings.TrimSpace(contentType))
	if semi := strings.IndexByte(media, ';'); semi >= 0 {
		media = strings.TrimSpace(media[:semi])
	}
	if media == "" {
		return true
	}
	if strings.HasPrefix(media, "text/") {
		return true
	}
	switch media {
	case "application/json", "application/xml", "application/x-www-form-urlencoded":
		return true
	}
	if strings.HasPrefix(media, "application/") &&
		(strings.HasSuffix(media, "+json") || strings.HasSuffix(media, "+xml")) {
		return true
	}
	return false
}

func isJSONSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r'
}

func skipJSONSpace(data []byte, at int) int {
	for at < len(data) && isJSONSpace(data[at]) {
		at++
	}
	return at
}

// jsonStringEnd returns the byte index immediately past the closing quote of a
// JSON string starting at `at`, and whether the string closed before EOF.
func jsonStringEnd(data []byte, at int) (int, bool) {
	for i := at + 1; i < len(data); i++ {
		if data[i] == '\\' {
			i++
		} else if data[i] == '"' {
			return i + 1, true
		}
	}
	return len(data), false
}

// jsonValueEnd returns the byte index past the JSON value starting at `at`, and
// whether the value completed before EOF.
func jsonValueEnd(data []byte, at int) (int, bool) {
	first := data[at]
	if first == '"' {
		return jsonStringEnd(data, at)
	}
	if first == '{' || first == '[' {
		depth := 0
		for i := at; i < len(data); i++ {
			ch := data[i]
			if ch == '"' {
				end, closed := jsonStringEnd(data, i)
				if !closed {
					return len(data), false
				}
				i = end - 1
			} else if ch == '{' || ch == '[' {
				depth++
			} else if ch == '}' || ch == ']' {
				depth--
				if depth == 0 {
					return i + 1, true
				}
			}
		}
		return len(data), false
	}
	i := at
	for i < len(data) && data[i] != ',' && data[i] != '}' && data[i] != ']' {
		i++
	}
	return i, i < len(data)
}

func isEmptyJSONValue(raw []byte) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return true
	}
	if bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte(`""`)) {
		return true
	}
	if len(trimmed) >= 2 &&
		((trimmed[0] == '[' && trimmed[len(trimmed)-1] == ']') ||
			(trimmed[0] == '{' && trimmed[len(trimmed)-1] == '}')) {
		return len(bytes.TrimSpace(trimmed[1:len(trimmed)-1])) == 0
	}
	return false
}

// withoutTokenFreeLinks replaces every non-empty JSON value under a named key
// at any depth with tokenFreeLinkLeftOutJSON. A truncated value is dropped with
// everything after it so a partial link is never handed over.
func withoutTokenFreeLinks(data []byte, keys []string, maximum int64) ([]byte, error) {
	if len(keys) == 0 || len(data) == 0 {
		return data, nil
	}
	wanted := make(map[string]struct{}, len(keys))
	for _, key := range keys {
		wanted[key] = struct{}{}
	}
	var out []byte
	from := 0
	for i := 0; i < len(data); i++ {
		if data[i] != '"' {
			continue
		}
		closeIdx, closed := jsonStringEnd(data, i)
		if !closed {
			break
		}
		var key string
		if err := json.Unmarshal(data[i:closeIdx], &key); err != nil {
			i = closeIdx - 1
			continue
		}
		colon := skipJSONSpace(data, closeIdx)
		if colon >= len(data) || data[colon] != ':' {
			i = closeIdx - 1
			continue
		}
		if _, match := wanted[key]; !match {
			i = closeIdx - 1
			continue
		}
		start := skipJSONSpace(data, colon+1)
		if start >= len(data) {
			if int64(len(out)+(i-from)) > maximum {
				return nil, safeError("response_too_large", "link redaction exceeds the HTTP response limit")
			}
			out = append(out, data[from:i]...)
			return out, nil
		}
		valEnd, complete := jsonValueEnd(data, start)
		if !complete {
			if int64(len(out)+(i-from)) > maximum {
				return nil, safeError("response_too_large", "link redaction exceeds the HTTP response limit")
			}
			out = append(out, data[from:i]...)
			return out, nil
		}
		if isEmptyJSONValue(data[start:valEnd]) {
			i = valEnd - 1
			continue
		}
		nextLen := int64(len(out)) + int64(start-from) + int64(len(tokenFreeLinkLeftOutJSON))
		if nextLen > maximum {
			return nil, safeError("response_too_large", "link redaction exceeds the HTTP response limit")
		}
		out = append(out, data[from:start]...)
		out = append(out, tokenFreeLinkLeftOutJSON...)
		from = valEnd
		i = valEnd - 1
	}
	if from == 0 {
		return data, nil
	}
	if int64(len(out)+len(data)-from) > maximum {
		return nil, safeError("response_too_large", "link redaction exceeds the HTTP response limit")
	}
	out = append(out, data[from:]...)
	return out, nil
}
