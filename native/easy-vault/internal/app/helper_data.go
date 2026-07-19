package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/contract"
	"github.com/agency-agent/easy/native/easy-vault/internal/dataclient"
	"github.com/agency-agent/easy/native/easy-vault/internal/opaque"
	"github.com/agency-agent/easy/native/easy-vault/internal/platformsignal"
	"github.com/agency-agent/easy/native/easy-vault/internal/protocol"
	"github.com/agency-agent/easy/native/easy-vault/internal/redact"
	"github.com/agency-agent/easy/native/easy-vault/internal/runtimehelper"
	"github.com/agency-agent/easy/native/easy-vault/internal/wire"
)

var (
	errHelperUsage     = errors.New("usage: easy-vault helper <request|release|exec> [options]")
	errHelperOptions   = errors.New("easy-vault helper options are invalid")
	errCapabilityInput = errors.New("easy-vault session capability input is invalid")
	errBodyInput       = errors.New("easy-vault request body input is invalid")
	errBindingInput    = errors.New("easy-vault use binding does not match the prepared session")
)

const (
	defaultDataSocket   = "/run/easy-vault/data.sock"
	defaultCapabilityFD = 3
	defaultMetadataFD   = 2
	noBodyFD            = -1
	capabilityEnv       = "EASY_VAULT_CAPABILITY"
	refCapabilitiesEnv  = "EASY_VAULT_REF_CAPABILITIES"
	bindingEnv          = "EASY_VAULT_BINDING_ID"
	maxCommandVaultRefs = 32
)

var vaultCommandRefPattern = regexp.MustCompile(`vault:\{([^{}\x00\r\n]{1,200})\}`)

func runHelper(ctx context.Context, arguments []string, stdin io.Reader, stdout, stderr io.Writer) error {
	if len(arguments) == 0 {
		return errHelperUsage
	}
	switch arguments[0] {
	case "request":
		return runHelperRequest(ctx, arguments[1:], stdin, stdout, stderr)
	case "release":
		return runHelperRelease(ctx, arguments[1:], stdout, stderr)
	case "exec":
		if err := runtimehelper.Run(arguments[1:]); err != nil {
			return errors.New("easy-vault helper could not start the command")
		}
		return nil
	case "use":
		return runHelperUseWithIO(ctx, arguments[1:], stdout, stderr)
	case "proxy":
		return runHelperProxy(ctx, arguments[1:], stdout, stderr)
	case "ssh", "sign":
		return runHelperSign(ctx, arguments[1:], stdin, stdout, stderr)
	default:
		return runAssistedCommand(ctx, arguments, stdout, stderr)
	}
}

func runAssistedCommand(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	arguments, err := runtimehelper.Parse(arguments)
	if err != nil {
		return err
	}
	references := commandVaultRefs(arguments[1:])
	if len(references) == 0 {
		return runtimehelper.Run(arguments)
	}
	capabilities, err := readRefCapabilities()
	if err != nil {
		return err
	}
	client := dataclient.New(defaultDataSocket, protocol.DefaultLimits())
	materials := make(map[string][]byte, len(references))
	defer func() {
		for _, material := range materials {
			clear(material)
		}
	}()
	for _, itemID := range references {
		capabilityText, found := capabilities[itemID]
		if !found {
			return errors.New("easy-vault command reference is not approved")
		}
		capability := opaque.Take([]byte(capabilityText))
		secret, resolveErr := client.ResolveSecret(ctx, capability, itemID)
		capability.Destroy()
		if resolveErr != nil {
			return resolveErr
		}
		resolveErr = secret.Use(func(value []byte) error {
			if len(value) == 0 || bytes.IndexByte(value, 0) >= 0 {
				return errors.New("easy-vault command value cannot be represented in argv")
			}
			materials[itemID] = append([]byte(nil), value...)
			return nil
		})
		secret.Destroy()
		if resolveErr != nil {
			return resolveErr
		}
	}
	resolved := append([]string(nil), arguments...)
	for index := 1; index < len(resolved); index++ {
		resolved[index] = replaceCommandRefs(resolved[index], materials)
	}
	patterns := make([][]byte, 0, len(materials))
	for _, material := range materials {
		patterns = append(patterns, material)
	}
	redactedStdout := redact.NewWriter(stdout, patterns)
	redactedStderr := redact.NewWriter(stderr, patterns)
	defer redactedStdout.Destroy()
	defer redactedStderr.Destroy()
	command := exec.Command(resolved[0], resolved[1:]...)
	command.Args = resolved
	command.Env = os.Environ()
	command.Stdin = os.Stdin
	command.Stdout = redactedStdout
	command.Stderr = redactedStderr
	if err := command.Start(); err != nil {
		return errors.New("easy-vault could not start the command")
	}
	waited := make(chan error, 1)
	go func() { waited <- command.Wait() }()
	var runErr error
	select {
	case runErr = <-waited:
	case <-ctx.Done():
		if signal, found := platformsignal.FromContext(ctx); found {
			_ = command.Process.Signal(signal)
		} else {
			_ = command.Process.Kill()
		}
		select {
		case runErr = <-waited:
		case <-time.After(5 * time.Second):
			_ = command.Process.Kill()
			runErr = <-waited
		}
	}
	stdoutErr := redactedStdout.Flush()
	stderrErr := redactedStderr.Flush()
	if runErr != nil {
		return runErr
	}
	if stdoutErr != nil {
		return stdoutErr
	}
	return stderrErr
}

func commandVaultRefs(arguments []string) []string {
	seen := make(map[string]struct{})
	values := make([]string, 0)
	for _, argument := range arguments {
		for _, match := range vaultCommandRefPattern.FindAllStringSubmatch(argument, -1) {
			itemID := match[1]
			if _, found := seen[itemID]; found {
				continue
			}
			seen[itemID] = struct{}{}
			values = append(values, itemID)
			if len(values) > maxCommandVaultRefs {
				return values
			}
		}
	}
	return values
}

func readRefCapabilities() (map[string]string, error) {
	encoded, found := os.LookupEnv(refCapabilitiesEnv)
	_ = os.Unsetenv(refCapabilitiesEnv)
	if !found || encoded == "" || len(encoded) > maxCommandVaultRefs*2048 {
		return nil, errors.New("easy-vault command references are not prepared")
	}
	capabilities := make(map[string]string)
	if json.Unmarshal([]byte(encoded), &capabilities) != nil || len(capabilities) == 0 || len(capabilities) > maxCommandVaultRefs {
		return nil, errors.New("easy-vault command reference capabilities are invalid")
	}
	for itemID, capability := range capabilities {
		if !validCommandItemID(itemID) || len(capability) < 16 || len(capability) > int(protocol.DefaultLimits().Capability) {
			return nil, errors.New("easy-vault command reference capabilities are invalid")
		}
	}
	return capabilities, nil
}

func validCommandItemID(value string) bool {
	return value != "" && len(value) <= 200 && !strings.ContainsAny(value, "{}\r\n\x00")
}

func replaceCommandRefs(argument string, materials map[string][]byte) string {
	return vaultCommandRefPattern.ReplaceAllStringFunc(argument, func(reference string) string {
		match := vaultCommandRefPattern.FindStringSubmatch(reference)
		if len(match) != 2 {
			return reference
		}
		material, found := materials[match[1]]
		if !found {
			return reference
		}
		return string(material)
	})
}

func runHelperUse(arguments []string) error {
	return runHelperUseWithIO(context.Background(), arguments, os.Stdout, os.Stderr)
}

func runHelperUseWithIO(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	binding := os.Getenv(bindingEnv)
	if len(arguments) > 0 && arguments[0] != "--" {
		if binding == "" || arguments[0] != binding {
			return errBindingInput
		}
		arguments = arguments[1:]
	}
	return runCompatibilityUse(ctx, arguments, stdout, stderr)
}

func runHelperProxy(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("helper proxy", flag.ContinueOnError)
	flags.SetOutput(stderr)
	dataSocket := flags.String("data-socket", defaultDataSocket, "broker data socket")
	capabilityFD := flags.Int("capability-fd", defaultCapabilityFD, "inherited session capability file descriptor")
	if err := flags.Parse(arguments); err != nil {
		return errHelperOptions
	}
	if flags.NArg() != 0 || *dataSocket == "" || !validCapabilityFD(*capabilityFD) {
		return errHelperOptions
	}
	capability, err := readCapability(*capabilityFD)
	if err != nil {
		return err
	}
	defer capability.Destroy()
	endpoint, err := dataclient.New(*dataSocket, protocol.DefaultLimits()).StartProxy(ctx, capability)
	if err != nil {
		return err
	}
	defer clear(endpoint.CACertPEM)
	return json.NewEncoder(stdout).Encode(endpoint)
}

func runCompatibilityUse(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	if len(arguments) > 0 && arguments[0] == "--" {
		arguments = arguments[1:]
	}
	if len(arguments) == 0 || arguments[0] == "" {
		return runtimehelper.ErrCommandRequired
	}
	capability, err := readCapability(defaultCapabilityFD)
	if err != nil {
		return err
	}
	defer capability.Destroy()
	endpoint, err := dataclient.New(defaultDataSocket, protocol.DefaultLimits()).StartProxy(ctx, capability)
	if err != nil {
		return err
	}
	defer clear(endpoint.CACertPEM)
	certificate, err := os.CreateTemp("", "easy-vault-ca-*.pem")
	if err != nil {
		return errors.New("easy-vault could not create child trust configuration")
	}
	certificatePath := certificate.Name()
	defer os.Remove(certificatePath)
	if _, err := certificate.Write(endpoint.CACertPEM); err != nil || certificate.Close() != nil || os.Chmod(certificatePath, 0o644) != nil {
		certificate.Close()
		return errors.New("easy-vault could not prepare child trust configuration")
	}
	proxyURL, err := urlWithCapability(endpoint.URL, capability)
	if err != nil {
		return err
	}
	environment := append([]string(nil), os.Environ()...)
	environment = append(environment, "HTTP_PROXY="+proxyURL, "HTTPS_PROXY="+proxyURL, "ALL_PROXY="+proxyURL, "SSL_CERT_FILE="+certificatePath, "NODE_EXTRA_CA_CERTS="+certificatePath)
	for _, alias := range endpoint.EnvAliases {
		environment = append(environment, alias+"="+endpoint.Marker)
	}
	command := exec.CommandContext(ctx, arguments[0], arguments[1:]...)
	command.Args = append([]string(nil), arguments...)
	command.Env, command.Dir, command.Stdin, command.Stdout, command.Stderr = environment, "", os.Stdin, stdout, stderr
	if err := command.Run(); err != nil {
		if exit, ok := err.(*exec.ExitError); ok {
			return exit
		}
		return errors.New("easy-vault helper could not start the command")
	}
	return nil
}

func urlWithCapability(endpoint string, capability *opaque.Bytes) (string, error) {
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Scheme != "http" || parsed.Host == "" {
		return "", errors.New("easy-vault proxy endpoint is invalid")
	}
	var value string
	err = capability.Use(func(bytes []byte) error { value = string(bytes); return nil })
	if err != nil {
		return "", err
	}
	parsed.User = url.UserPassword("easy-vault", value)
	return parsed.String(), nil
}

func runHelperSign(ctx context.Context, arguments []string, stdin io.Reader, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("helper sign", flag.ContinueOnError)
	flags.SetOutput(stderr)
	dataSocket := flags.String("data-socket", defaultDataSocket, "broker data socket")
	capabilityFD := flags.Int("capability-fd", defaultCapabilityFD, "inherited session capability file descriptor")
	host := flags.String("host", "", "SSH destination host")
	port := flags.Uint("port", 22, "SSH destination port")
	user := flags.String("user", "", "SSH destination user")
	hostKey := flags.String("host-key-sha256", "", "SSH server host key fingerprint")
	if err := flags.Parse(arguments); err != nil {
		return errHelperOptions
	}
	if flags.NArg() != 0 || *dataSocket == "" || *host == "" || *user == "" || *hostKey == "" || *port == 0 || *port > 65535 || !validCapabilityFD(*capabilityFD) {
		return errHelperOptions
	}
	capability, err := readCapability(*capabilityFD)
	if err != nil {
		return err
	}
	defer capability.Destroy()
	data, err := io.ReadAll(io.LimitReader(stdin, contract.MaxRequestBytes+1))
	if err != nil || len(data) == 0 || len(data) > contract.MaxRequestBytes {
		clear(data)
		return errBodyInput
	}
	defer clear(data)
	signature, err := dataclient.New(*dataSocket, protocol.DefaultLimits()).SignSSH(ctx, capability, wire.SSHSignRequest{Host: *host, Port: uint16(*port), User: *user, HostKeySHA256: *hostKey}, data)
	if err != nil {
		return err
	}
	defer clear(signature.PublicKey)
	defer clear(signature.Signature)
	return json.NewEncoder(stdout).Encode(signature)
}

func runHelperRequest(
	ctx context.Context,
	arguments []string,
	stdin io.Reader,
	stdout, stderr io.Writer,
) error {
	flags := flag.NewFlagSet("helper request", flag.ContinueOnError)
	flags.SetOutput(stderr)
	dataSocket := flags.String("data-socket", defaultDataSocket, "broker data socket")
	capabilityFD := flags.Int("capability-fd", defaultCapabilityFD, "inherited session capability file descriptor")
	bodyFD := flags.Int("body-fd", noBodyFD, "request body file descriptor; -1 sends no body")
	metadataFD := flags.Int("metadata-fd", defaultMetadataFD, "response metadata file descriptor; -1 disables metadata")
	method := flags.String("method", "GET", "HTTP method")
	targetURL := flags.String("url", "", "absolute HTTP URL")
	timeout := flags.Duration("timeout", 30*time.Second, "HTTP request timeout")
	var headers headerFlags
	flags.Var(&headers, "header", "request header in Name: value form; repeatable")
	if err := flags.Parse(arguments); err != nil {
		return errHelperOptions
	}
	if flags.NArg() != 0 || *dataSocket == "" || *targetURL == "" || *method == "" ||
		*timeout <= 0 || *timeout > 120*time.Second || !validCapabilityFD(*capabilityFD) ||
		!validBodyFD(*bodyFD, *capabilityFD, *metadataFD) || !validMetadataFD(*metadataFD, *capabilityFD) {
		return errHelperOptions
	}

	capability, err := readCapability(*capabilityFD)
	if err != nil {
		return err
	}
	defer capability.Destroy()
	body, err := readBodyFD(*bodyFD, stdin)
	if err != nil {
		return err
	}
	defer clear(body)

	requestContext, cancel := context.WithTimeout(ctx, *timeout+2*time.Second)
	defer cancel()
	client := dataclient.New(*dataSocket, protocol.DefaultLimits())
	response, responseBody, err := client.Execute(requestContext, capability, wire.ExecuteHTTPRequest{
		Method: *method, URL: *targetURL, Headers: []contract.Header(headers), TimeoutMs: timeout.Milliseconds(),
	}, body)
	if err != nil {
		return err
	}
	defer clear(responseBody)
	if err := writeResponseMetadata(*metadataFD, stderr, response); err != nil {
		return errors.New("easy-vault response metadata output failed")
	}
	if _, err := io.Copy(stdout, bytes.NewReader(responseBody)); err != nil {
		return errors.New("easy-vault response body output failed")
	}
	return nil
}

func runHelperRelease(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("helper release", flag.ContinueOnError)
	flags.SetOutput(stderr)
	dataSocket := flags.String("data-socket", defaultDataSocket, "broker data socket")
	capabilityFD := flags.Int("capability-fd", defaultCapabilityFD, "inherited session capability file descriptor")
	sessionID := flags.String("session-id", "", "vault use session ID")
	timeout := flags.Duration("timeout", 2*time.Second, "release timeout")
	if err := flags.Parse(arguments); err != nil {
		return errHelperOptions
	}
	if flags.NArg() != 0 || *dataSocket == "" || *sessionID == "" || *timeout <= 0 ||
		*timeout > 30*time.Second || !validCapabilityFD(*capabilityFD) {
		return errHelperOptions
	}
	capability, err := readCapability(*capabilityFD)
	if err != nil {
		return err
	}
	defer capability.Destroy()
	releaseContext, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()
	client := dataclient.New(*dataSocket, protocol.DefaultLimits())
	if err := client.Release(releaseContext, capability, *sessionID); err != nil {
		return err
	}
	return json.NewEncoder(stdout).Encode(wire.Acknowledgement{OK: true, Affected: 1})
}

type headerFlags []contract.Header

func (values *headerFlags) String() string { return "" }

func (values *headerFlags) Set(value string) error {
	name, headerValue, found := strings.Cut(value, ":")
	name = strings.TrimSpace(name)
	headerValue = strings.TrimLeft(headerValue, " \t")
	if !found || name == "" {
		return errHelperOptions
	}
	*values = append(*values, contract.Header{Name: name, Value: headerValue})
	return nil
}

func readCapability(fd int) (*opaque.Bytes, error) {
	if value, ok := os.LookupEnv(capabilityEnv); ok {
		_ = os.Unsetenv(capabilityEnv)
		bytes := []byte(value)
		if len(bytes) < 16 || len(bytes) > int(protocol.DefaultLimits().Capability) {
			clear(bytes)
			return nil, errCapabilityInput
		}
		return opaque.Take(bytes), nil
	}
	return readCapabilityFD(fd)
}

func readCapabilityFD(fd int) (*opaque.Bytes, error) {
	file := os.NewFile(uintptr(fd), "easy-vault-session-capability")
	if file == nil {
		return nil, errCapabilityInput
	}
	defer file.Close()
	return readCapabilityBytes(file)
}

func readCapabilityBytes(reader io.Reader) (*opaque.Bytes, error) {
	value, err := io.ReadAll(io.LimitReader(reader, int64(protocol.DefaultLimits().Capability)+1))
	if err != nil || len(value) < 16 || len(value) > int(protocol.DefaultLimits().Capability) {
		clear(value)
		return nil, errCapabilityInput
	}
	return opaque.Take(value), nil
}

func readBodyFD(fd int, stdin io.Reader) ([]byte, error) {
	if fd == noBodyFD {
		return nil, nil
	}
	reader := stdin
	var file *os.File
	if fd != 0 {
		file = os.NewFile(uintptr(fd), "easy-vault-request-body")
		if file == nil {
			return nil, errBodyInput
		}
		defer file.Close()
		reader = file
	}
	body, err := io.ReadAll(io.LimitReader(reader, contract.MaxRequestBytes+1))
	if err != nil || len(body) > contract.MaxRequestBytes {
		clear(body)
		return nil, errBodyInput
	}
	return body, nil
}

func writeResponseMetadata(fd int, stderr io.Writer, response wire.HTTPResponse) error {
	if fd == -1 {
		return nil
	}
	writer := stderr
	var file *os.File
	if fd != 2 {
		file = os.NewFile(uintptr(fd), "easy-vault-response-metadata")
		if file == nil {
			return errHelperOptions
		}
		defer file.Close()
		writer = file
	}
	return json.NewEncoder(writer).Encode(response)
}

func validCapabilityFD(fd int) bool {
	return fd >= 3
}

func validBodyFD(fd, capabilityFD, metadataFD int) bool {
	return (fd == noBodyFD || fd == 0 || fd >= 3) && fd != capabilityFD && (fd == noBodyFD || fd != metadataFD)
}

func validMetadataFD(fd, capabilityFD int) bool {
	return (fd == -1 || fd == 2 || fd >= 3) && fd != capabilityFD
}
