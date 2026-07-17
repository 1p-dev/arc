package runtimehelper

import "errors"

var ErrCommandRequired = errors.New("helper requires a command after --")

func Parse(arguments []string) ([]string, error) {
	if len(arguments) > 0 && arguments[0] == "--" {
		arguments = arguments[1:]
	}
	if len(arguments) == 0 || arguments[0] == "" {
		return nil, ErrCommandRequired
	}
	return append([]string(nil), arguments...), nil
}
