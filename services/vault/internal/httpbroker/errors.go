package httpbroker

import "errors"

type SafeError struct {
	code    string
	message string
}

func (e *SafeError) Error() string { return e.message }
func (e *SafeError) Code() string  { return e.code }

func safeError(code, message string) error {
	return &SafeError{code: code, message: message}
}

func PublicError(err error) (code, message string) {
	var safe *SafeError
	if errors.As(err, &safe) {
		return safe.code, safe.message
	}
	return "internal_error", "the broker could not complete the request"
}
