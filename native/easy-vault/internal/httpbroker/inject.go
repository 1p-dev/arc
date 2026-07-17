package httpbroker

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
)

func injectCredential(
	policy contract.HTTPPolicy,
	target *url.URL,
	headers http.Header,
	body []byte,
	secret []byte,
) (*url.URL, []byte, error) {
	if len(secret) == 0 {
		return nil, nil, safeError("secret_invalid", "the authorised credential is empty")
	}
	resultURL := cloneURL(target)
	resultBody := append([]byte(nil), body...)
	switch policy.Injection.Type {
	case "bearer":
		if !validSecretHeader(secret) {
			return nil, nil, safeError("secret_invalid", "the authorised credential cannot be used in an HTTP header")
		}
		name := policy.Injection.Header
		if name == "" {
			name = "Authorization"
		}
		headers.Set(name, "Bearer "+string(secret))
	case "header":
		if !validSecretHeader(secret) {
			return nil, nil, safeError("secret_invalid", "the authorised credential cannot be used in an HTTP header")
		}
		headers.Set(policy.Injection.Name, string(secret))
	case "basic":
		value := make([]byte, 0, len(policy.Injection.Username)+1+len(secret))
		value = append(value, policy.Injection.Username...)
		value = append(value, ':')
		value = append(value, secret...)
		headers.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString(value))
		clear(value)
	case "query":
		query := resultURL.Query()
		query.Set(policy.Injection.Name, string(secret))
		resultURL.RawQuery = query.Encode()
	case "path":
		if !validPathSecret(secret) {
			return nil, nil, safeError("secret_invalid", "the authorised credential cannot be used in the URL path")
		}
		path, rawPath, err := injectPath(resultURL.Path, policy.Injection.Marker, secret)
		if err != nil {
			return nil, nil, err
		}
		resultURL.Path = path
		resultURL.RawPath = rawPath
	case "json-pointer":
		if !utf8.Valid(secret) {
			return nil, nil, safeError("secret_invalid", "the authorised credential is not valid UTF-8")
		}
		injected, err := injectJSONPointer(resultBody, policy.Injection.Pointer, string(secret))
		if err != nil {
			return nil, nil, err
		}
		if int64(len(injected)) > policy.MaxRequestBytes {
			clear(injected)
			return nil, nil, safeError("request_too_large", "credential injection exceeds the HTTP request limit")
		}
		clear(resultBody)
		resultBody = injected
		headers.Set("Content-Type", "application/json")
	default:
		return nil, nil, safeError("policy_invalid", "the vault use injection policy is invalid")
	}
	if err := validateInjectedShape(policy, resultURL, headers, resultBody); err != nil {
		clear(resultBody)
		return nil, nil, err
	}
	return resultURL, resultBody, nil
}

func validateInjectedShape(policy contract.HTTPPolicy, target *url.URL, headers http.Header, body []byte) error {
	if len(target.String()) > maxURLBytes || int64(len(body)) > policy.MaxRequestBytes {
		return safeError("request_too_large", "credential injection exceeds the HTTP request limit")
	}
	headerCount := 0
	headerBytes := 0
	for name, values := range headers {
		for _, value := range values {
			headerCount++
			headerBytes += len(name) + len(value) + 4
			if headerCount > maxRequestHeaders || headerBytes > maxRequestHeaderBytes {
				return safeError("request_too_large", "credential injection exceeds the HTTP request limit")
			}
		}
	}
	return nil
}

func validSecretHeader(value []byte) bool {
	if !utf8.Valid(value) {
		return false
	}
	for _, character := range value {
		if character < 0x20 || character == 0x7f {
			return false
		}
	}
	return true
}

func validPathSecret(value []byte) bool {
	if !utf8.Valid(value) || bytes.Equal(value, []byte(".")) || bytes.Equal(value, []byte("..")) {
		return false
	}
	for _, character := range value {
		if character < 0x20 || character == 0x7f || character == '/' || character == '\\' || character == '%' {
			return false
		}
	}
	return true
}

func injectPath(pathValue, marker string, secret []byte) (string, string, error) {
	if strings.Count(pathValue, marker) != 1 {
		return "", "", safeError("injection_conflict", "the HTTP request must contain one path marker")
	}
	parts := strings.SplitN(pathValue, marker, 2)
	rawPath := escapePath(parts[0]) + url.PathEscape(string(secret)) + escapePath(parts[1])
	decoded, err := url.PathUnescape(rawPath)
	if err != nil {
		return "", "", safeError("secret_invalid", "the authorised credential cannot be used in the URL path")
	}
	return decoded, rawPath, nil
}

func escapePath(value string) string {
	return strings.ReplaceAll(url.PathEscape(value), "%2F", "/")
}

func injectJSONPointer(body []byte, pointer, secret string) ([]byte, error) {
	value, err := decodeStrictJSON(body)
	if err != nil {
		return nil, safeError("body_invalid", "the HTTP request body is not strict JSON")
	}
	segments, err := pointerSegments(pointer)
	if err != nil || len(segments) == 0 {
		return nil, safeError("policy_invalid", "the vault use JSON pointer is invalid")
	}
	if err := setPointer(value, segments, secret); err != nil {
		return nil, safeError("body_invalid", "the HTTP request body does not contain the injection path")
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return nil, safeError("body_invalid", "the HTTP request body could not be encoded")
	}
	return encoded, nil
}

func replaceJSONPointerMarker(body []byte, pointer, marker string) ([]byte, error) {
	value, err := decodeStrictJSON(body)
	if err != nil {
		return nil, safeError("body_invalid", "the HTTP request body is not strict JSON")
	}
	segments, err := pointerSegments(pointer)
	if err != nil || len(segments) == 0 {
		return nil, safeError("policy_invalid", "the vault use JSON pointer is invalid")
	}
	current, err := getPointer(value, segments)
	if err != nil || current != marker {
		return nil, safeError("marker_denied", "the compatibility request does not contain its credential marker")
	}
	if err := setPointer(value, segments, ""); err != nil {
		return nil, safeError("body_invalid", "the HTTP request body does not contain the injection path")
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return nil, safeError("body_invalid", "the HTTP request body could not be encoded")
	}
	return encoded, nil
}

func decodeStrictJSON(body []byte) (any, error) {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	value, err := readJSONValue(decoder)
	if err != nil {
		return nil, err
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("trailing JSON value")
	}
	return value, nil
}

func readJSONValue(decoder *json.Decoder) (any, error) {
	token, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	delimiter, isDelimiter := token.(json.Delim)
	if !isDelimiter {
		return token, nil
	}
	switch delimiter {
	case '{':
		object := make(map[string]any)
		for decoder.More() {
			keyToken, err := decoder.Token()
			if err != nil {
				return nil, err
			}
			key, ok := keyToken.(string)
			if !ok {
				return nil, errors.New("JSON object key is invalid")
			}
			if _, duplicate := object[key]; duplicate {
				return nil, errors.New("JSON object contains a duplicate key")
			}
			value, err := readJSONValue(decoder)
			if err != nil {
				return nil, err
			}
			object[key] = value
		}
		closing, err := decoder.Token()
		if err != nil || closing != json.Delim('}') {
			return nil, errors.New("JSON object is not closed")
		}
		return object, nil
	case '[':
		array := make([]any, 0)
		for decoder.More() {
			value, err := readJSONValue(decoder)
			if err != nil {
				return nil, err
			}
			array = append(array, value)
		}
		closing, err := decoder.Token()
		if err != nil || closing != json.Delim(']') {
			return nil, errors.New("JSON array is not closed")
		}
		return array, nil
	default:
		return nil, errors.New("JSON delimiter is invalid")
	}
}

func pointerSegments(pointer string) ([]string, error) {
	if !strings.HasPrefix(pointer, "/") {
		return nil, errors.New("JSON pointer is invalid")
	}
	raw := strings.Split(pointer[1:], "/")
	segments := make([]string, len(raw))
	for index, segment := range raw {
		var decoded strings.Builder
		for offset := 0; offset < len(segment); offset++ {
			if segment[offset] != '~' {
				decoded.WriteByte(segment[offset])
				continue
			}
			if offset+1 >= len(segment) || (segment[offset+1] != '0' && segment[offset+1] != '1') {
				return nil, errors.New("JSON pointer escape is invalid")
			}
			offset++
			if segment[offset] == '0' {
				decoded.WriteByte('~')
			} else {
				decoded.WriteByte('/')
			}
		}
		segments[index] = decoded.String()
	}
	return segments, nil
}

func setPointer(current any, segments []string, secret string) error {
	if len(segments) == 0 {
		return errors.New("JSON pointer is empty")
	}
	if len(segments) == 1 {
		switch container := current.(type) {
		case map[string]any:
			if _, exists := container[segments[0]]; !exists {
				return errors.New("JSON object key does not exist")
			}
			container[segments[0]] = secret
			return nil
		case []any:
			index, err := strconv.Atoi(segments[0])
			if err != nil || index < 0 || index >= len(container) {
				return errors.New("JSON array index is invalid")
			}
			container[index] = secret
			return nil
		default:
			return errors.New("JSON pointer parent is not a container")
		}
	}
	switch container := current.(type) {
	case map[string]any:
		next, exists := container[segments[0]]
		if !exists {
			return errors.New("JSON object key does not exist")
		}
		return setPointer(next, segments[1:], secret)
	case []any:
		index, err := strconv.Atoi(segments[0])
		if err != nil || index < 0 || index >= len(container) {
			return errors.New("JSON array index is invalid")
		}
		return setPointer(container[index], segments[1:], secret)
	default:
		return fmt.Errorf("JSON pointer traverses %T", current)
	}
}

func getPointer(current any, segments []string) (string, error) {
	if len(segments) == 0 {
		return "", errors.New("JSON pointer is empty")
	}
	var next any
	switch container := current.(type) {
	case map[string]any:
		var exists bool
		next, exists = container[segments[0]]
		if !exists {
			return "", errors.New("JSON object key does not exist")
		}
	case []any:
		index, err := strconv.Atoi(segments[0])
		if err != nil || index < 0 || index >= len(container) {
			return "", errors.New("JSON array index is invalid")
		}
		next = container[index]
	default:
		return "", fmt.Errorf("JSON pointer traverses %T", current)
	}
	if len(segments) == 1 {
		value, ok := next.(string)
		if !ok {
			return "", errors.New("JSON pointer value is not a string")
		}
		return value, nil
	}
	return getPointer(next, segments[1:])
}

func headersFromContract(values []contract.Header) http.Header {
	headers := make(http.Header, len(values))
	for _, value := range values {
		headers.Add(value.Name, value.Value)
	}
	return headers
}

func cloneURL(value *url.URL) *url.URL {
	cloned := *value
	return &cloned
}
