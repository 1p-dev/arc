package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/1p-dev/1p/services/vault/internal/contract"
	"github.com/1p-dev/1p/services/vault/internal/dataclient"
	"github.com/1p-dev/1p/services/vault/internal/opaque"
	"github.com/1p-dev/1p/services/vault/internal/protocol"
	"github.com/1p-dev/1p/services/vault/internal/runtimehelper"
	"github.com/1p-dev/1p/services/vault/internal/wire"
)

var (
	errHelperUsage     = errors.New("usage: player-one-vault helper <request|release|exec> [options]")
	errHelperOptions   = errors.New("player-one-vault helper options are invalid")
	errCapabilityInput = errors.New("player-one-vault session capability input is invalid")
	errBodyInput       = errors.New("player-one-vault request body input is invalid")
	errBindingInput    = errors.New("player-one-vault use binding does not match the prepared session")
	errFileUsage       = errors.New("usage: player-one-vault file NAME=vault:{item-id} [NAME=vault:{item-id} ...] -- command [arguments...]")
	errFileBinding     = errors.New("player-one-vault file bindings must be unique environment names assigned to exact vault references")
)

const (
	defaultDataSocket   = "/run/player-one-vault/data.sock"
	defaultCapabilityFD = 3
	defaultMetadataFD   = 2
	noBodyFD            = -1
	capabilityEnv       = "PLAYER_ONE_VAULT_CAPABILITY"
	refCapabilitiesEnv  = "PLAYER_ONE_VAULT_REF_CAPABILITIES"
	bindingEnv          = "PLAYER_ONE_VAULT_BINDING_ID"
	maxCommandVaultRefs = 32
	// The directory a `file` run keeps its key files in is named
	// <prefix><launcher pid>-<random>, directly under $TMPDIR.
	vaultMaterialsDirectoryPrefix = ".player-one-vault-materials-"
)

var vaultCommandRefPattern = regexp.MustCompile(
	`vault:\{([^{}\x00\r\n]{1,200})\}|vault:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})`,
)
var vaultFileEnvironmentPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

type vaultCommandRefOccurrence struct {
	start  int
	end    int
	itemID string
}

type vaultFileBinding struct {
	environment string
	itemID      string
}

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
			return errors.New("player-one-vault helper could not start the command")
		}
		return nil
	case "use":
		return runHelperUseWithIO(ctx, arguments[1:], stdout, stderr)
	case "proxy":
		return runHelperProxy(ctx, arguments[1:], stdout, stderr)
	case "ssh", "sign":
		return runHelperSign(ctx, arguments[1:], stdin, stdout, stderr)
	case "file":
		return runAssistedFileCommand(ctx, arguments[1:], stdout, stderr)
	default:
		return runAssistedCommand(ctx, arguments, stdout, stderr)
	}
}

func runAssistedCommand(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	arguments, err := runtimehelper.Parse(arguments)
	if err != nil {
		return err
	}
	arguments = stripEnvCommandSeparator(arguments)
	references := commandVaultRefs(arguments[1:])
	if len(references) == 0 {
		return runtimehelper.Run(arguments)
	}
	if len(references) > maxCommandVaultRefs {
		return errors.New("player-one-vault command has too many references")
	}
	materials, err := resolveCommandMaterials(ctx, references)
	if err != nil {
		return err
	}
	defer destroyCommandMaterials(materials)
	for _, itemID := range references {
		material := materials[itemID]
		if len(material) == 0 || bytes.IndexByte(material, 0) >= 0 {
			return errors.New("player-one-vault command value cannot be represented in argv; use player-one-vault file")
		}
	}
	resolved := append([]string(nil), arguments...)
	for index := 1; index < len(resolved); index++ {
		resolved[index] = replaceCommandRefs(resolved[index], materials)
	}
	return runMaterialisedCommand(ctx, resolved, os.Environ(), stdout, stderr, commandMaterialPatterns(materials), nil)
}

func stripEnvCommandSeparator(arguments []string) []string {
	if len(arguments) < 4 || arguments[0] != "env" {
		return arguments
	}
	separator := 1
	for separator < len(arguments) {
		name, _, assignment := strings.Cut(arguments[separator], "=")
		if !assignment || !vaultFileEnvironmentPattern.MatchString(name) {
			break
		}
		separator++
	}
	if separator == 1 || separator >= len(arguments)-1 || arguments[separator] != "--" {
		return arguments
	}
	return append(arguments[:separator], arguments[separator+1:]...)
}

func runAssistedFileCommand(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	bindings, command, err := parseVaultFileCommand(arguments)
	if err != nil {
		return err
	}
	if len(commandVaultRefs(command[1:])) != 0 {
		return errors.New("player-one-vault file does not replace references in command arguments; use the supplied file environment names")
	}
	references := fileBindingReferences(bindings)
	materials, err := resolveCommandMaterials(ctx, references)
	if err != nil {
		return err
	}
	defer destroyCommandMaterials(materials)
	environment, directoryLock, cleanup, err := prepareVaultMaterialFiles(bindings, materials, os.Environ())
	if err != nil {
		return err
	}
	defer cleanup()
	// The command inherits the lock on the directory, so a launcher that is killed
	// leaves the lock held for as long as the command runs.
	var inherited []*os.File
	if directoryLock != nil {
		inherited = append(inherited, directoryLock)
	}
	return runMaterialisedCommand(ctx, command, environment, stdout, stderr, commandMaterialPatterns(materials), inherited)
}

func parseVaultFileCommand(arguments []string) ([]vaultFileBinding, []string, error) {
	separator := -1
	for index, argument := range arguments {
		if argument == "--" {
			separator = index
			break
		}
	}
	if separator < 1 || separator == len(arguments)-1 || separator > maxCommandVaultRefs {
		return nil, nil, errFileUsage
	}
	bindings := make([]vaultFileBinding, 0, separator)
	seenEnvironment := make(map[string]struct{}, separator)
	for _, argument := range arguments[:separator] {
		environment, reference, found := strings.Cut(argument, "=")
		itemID, validReference := exactVaultCommandRef(reference)
		if !found || !vaultFileEnvironmentPattern.MatchString(environment) || !validReference {
			return nil, nil, errFileBinding
		}
		if _, duplicate := seenEnvironment[environment]; duplicate {
			return nil, nil, errFileBinding
		}
		seenEnvironment[environment] = struct{}{}
		bindings = append(bindings, vaultFileBinding{environment: environment, itemID: itemID})
	}
	command, err := runtimehelper.Parse(arguments[separator+1:])
	if err != nil {
		return nil, nil, errFileUsage
	}
	return bindings, command, nil
}

func fileBindingReferences(bindings []vaultFileBinding) []string {
	seen := make(map[string]struct{}, len(bindings))
	references := make([]string, 0, len(bindings))
	for _, binding := range bindings {
		if _, found := seen[binding.itemID]; found {
			continue
		}
		seen[binding.itemID] = struct{}{}
		references = append(references, binding.itemID)
	}
	return references
}

func resolveCommandMaterials(ctx context.Context, references []string) (map[string][]byte, error) {
	if len(references) == 0 || len(references) > maxCommandVaultRefs {
		return nil, errors.New("player-one-vault command references are invalid")
	}
	capabilities, err := readRefCapabilities()
	if err != nil {
		return nil, err
	}
	client := dataclient.New(defaultDataSocket, protocol.DefaultLimits())
	materials := make(map[string][]byte, len(references))
	for _, itemID := range references {
		capabilityText, found := capabilities[itemID]
		if !found {
			destroyCommandMaterials(materials)
			return nil, errors.New("player-one-vault command reference is not approved")
		}
		capability := opaque.Take([]byte(capabilityText))
		secret, resolveErr := client.ResolveSecret(ctx, capability, itemID)
		capability.Destroy()
		if resolveErr != nil {
			destroyCommandMaterials(materials)
			return nil, resolveErr
		}
		resolveErr = secret.Use(func(value []byte) error {
			materials[itemID] = append([]byte(nil), value...)
			return nil
		})
		secret.Destroy()
		if resolveErr != nil {
			destroyCommandMaterials(materials)
			return nil, resolveErr
		}
	}
	return materials, nil
}

func commandMaterialPatterns(materials map[string][]byte) [][]byte {
	patterns := make([][]byte, 0, len(materials))
	for _, material := range materials {
		if len(material) != 0 {
			patterns = append(patterns, material)
		}
	}
	return patterns
}

func destroyCommandMaterials(materials map[string][]byte) {
	for _, material := range materials {
		clear(material)
	}
}

// prepareVaultMaterialFiles writes the key files into a private directory and returns the
// environment that names them, the lock on the directory (nil where the filesystem has no
// flock; the caller hands it to the command so a killed launcher leaves it held) and the
// cleanup that removes the directory and then lets go of the lock.
func prepareVaultMaterialFiles(bindings []vaultFileBinding, materials map[string][]byte, environment []string) ([]string, *os.File, func(), error) {
	// The launcher's pid is part of the name so the gateway's sweep can tell a
	// directory a killed launcher left behind from one whose launcher is still
	// running (runtime/src/vault/material-dirs.ts owns the other half).
	directory, err := os.MkdirTemp("", vaultMaterialsDirectoryPrefix+strconv.Itoa(os.Getpid())+"-")
	if err != nil || os.Chmod(directory, 0o700) != nil {
		if directory != "" {
			_ = os.RemoveAll(directory)
		}
		return nil, nil, nil, errors.New("player-one-vault could not prepare private material files")
	}
	// The lock comes before any key is written, so a key never sits in a directory
	// the sweep could take for free.
	lock, err := lockMaterialDirectory(directory)
	if err != nil {
		_ = os.RemoveAll(directory)
		return nil, nil, nil, errors.New("player-one-vault could not prepare private material files")
	}
	cleanup := func() {
		_ = os.RemoveAll(directory)
		_ = lock.Close()
	}
	paths := make(map[string]string, len(materials))
	for index, binding := range bindings {
		path, found := paths[binding.itemID]
		if !found {
			path = directory + string(os.PathSeparator) + "material-" + strconv.Itoa(index+1)
			file, openErr := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if openErr != nil {
				cleanup()
				return nil, nil, nil, errors.New("player-one-vault could not prepare private material files")
			}
			material := materials[binding.itemID]
			_, writeErr := file.Write(material)
			closeErr := file.Close()
			if writeErr != nil || closeErr != nil {
				cleanup()
				return nil, nil, nil, errors.New("player-one-vault could not prepare private material files")
			}
			paths[binding.itemID] = path
		}
		environment = upsertEnvironment(environment, binding.environment, path)
	}
	return environment, lock, cleanup, nil
}

func upsertEnvironment(environment []string, name, value string) []string {
	prefix := name + "="
	result := make([]string, 0, len(environment)+1)
	for _, entry := range environment {
		if !strings.HasPrefix(entry, prefix) {
			result = append(result, entry)
		}
	}
	return append(result, prefix+value)
}

func commandVaultRefs(arguments []string) []string {
	seen := make(map[string]struct{})
	values := make([]string, 0)
	for _, argument := range arguments {
		for _, occurrence := range vaultCommandRefOccurrences(argument) {
			itemID := occurrence.itemID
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
		return nil, errors.New("player-one-vault command references are not prepared")
	}
	capabilities := make(map[string]string)
	if json.Unmarshal([]byte(encoded), &capabilities) != nil || len(capabilities) == 0 || len(capabilities) > maxCommandVaultRefs {
		return nil, errors.New("player-one-vault command reference capabilities are invalid")
	}
	for itemID, capability := range capabilities {
		if !validCommandItemID(itemID) || len(capability) < 16 || len(capability) > int(protocol.DefaultLimits().Capability) {
			return nil, errors.New("player-one-vault command reference capabilities are invalid")
		}
	}
	return capabilities, nil
}

func validCommandItemID(value string) bool {
	return value != "" && len(value) <= 200 && !strings.ContainsAny(value, "{}\r\n\x00")
}

func exactVaultCommandRef(reference string) (string, bool) {
	occurrences := vaultCommandRefOccurrences(reference)
	if len(occurrences) != 1 || occurrences[0].start != 0 || occurrences[0].end != len(reference) {
		return "", false
	}
	return occurrences[0].itemID, true
}

func vaultCommandRefOccurrences(argument string) []vaultCommandRefOccurrence {
	matches := vaultCommandRefPattern.FindAllStringSubmatchIndex(argument, -1)
	occurrences := make([]vaultCommandRefOccurrence, 0, len(matches))
	for _, match := range matches {
		if len(match) != 6 {
			continue
		}
		itemStart, itemEnd := match[2], match[3]
		bare := false
		if itemStart < 0 {
			itemStart, itemEnd = match[4], match[5]
			bare = true
		}
		if itemStart < 0 || itemEnd < itemStart {
			continue
		}
		if bare && match[1] < len(argument) && isBareVaultRefContinuation(argument[match[1]]) {
			continue
		}
		occurrences = append(occurrences, vaultCommandRefOccurrence{
			start:  match[0],
			end:    match[1],
			itemID: argument[itemStart:itemEnd],
		})
	}
	return occurrences
}

func isBareVaultRefContinuation(value byte) bool {
	return value >= 'a' && value <= 'z' ||
		value >= 'A' && value <= 'Z' ||
		value >= '0' && value <= '9' ||
		value == '-' || value == '_' || value == '{' || value == '}'
}

func replaceCommandRefs(argument string, materials map[string][]byte) string {
	occurrences := vaultCommandRefOccurrences(argument)
	if len(occurrences) == 0 {
		return argument
	}
	var resolved strings.Builder
	resolved.Grow(len(argument))
	last := 0
	for _, occurrence := range occurrences {
		resolved.WriteString(argument[last:occurrence.start])
		if material, found := materials[occurrence.itemID]; found {
			resolved.Write(material)
		} else {
			resolved.WriteString(argument[occurrence.start:occurrence.end])
		}
		last = occurrence.end
	}
	resolved.WriteString(argument[last:])
	return resolved.String()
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
	certificate, err := os.CreateTemp("", "player-one-vault-ca-*.pem")
	if err != nil {
		return errors.New("player-one-vault could not create child trust configuration")
	}
	certificatePath := certificate.Name()
	defer os.Remove(certificatePath)
	if _, err := certificate.Write(endpoint.CACertPEM); err != nil || certificate.Close() != nil || os.Chmod(certificatePath, 0o644) != nil {
		certificate.Close()
		return errors.New("player-one-vault could not prepare child trust configuration")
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
	runErr := command.Run()
	reportProxyDenials(stderr, capability)
	if runErr != nil {
		if exit, ok := runErr.(*exec.ExitError); ok {
			return exit
		}
		return errors.New("player-one-vault helper could not start the command")
	}
	return nil
}

// reportProxyDenials echoes the broker's policy denials to the child's
// stderr, where the caller (and the agent driving it) actually reads
// failures. The child's own error for a refused CONNECT is typically an
// opaque "tunnel error", so this line is the only actionable signal.
// Best-effort: an older broker or an already-released session stays silent.
func reportProxyDenials(stderr io.Writer, capability *opaque.Bytes) {
	reportContext, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	report, err := dataclient.New(defaultDataSocket, protocol.DefaultLimits()).ProxyReport(reportContext, capability)
	if err != nil || len(report.Denied) == 0 {
		return
	}
	total := 0
	for _, denial := range report.Denied {
		total += denial.Count
	}
	fmt.Fprintf(stderr, "player-one-vault: the connection policy blocked %d request(s) through the secure proxy:\n", total)
	const maxReportedDenials = 8
	for index, denial := range report.Denied {
		if index == maxReportedDenials {
			fmt.Fprintf(stderr, "player-one-vault:   ... and %d more distinct destinations\n", len(report.Denied)-index)
			break
		}
		fmt.Fprintf(stderr, "player-one-vault:   %s %s%s (%s, x%d)\n",
			denial.Method, denial.Authority, denial.Path, denialReasonText(denial.Reason), denial.Count)
	}
}

func denialReasonText(reason string) string {
	switch reason {
	case "destination_denied":
		return "destination not allowed by the connection policy"
	case "path_denied":
		return "path not allowed by the connection policy"
	case "method_denied":
		return "method not allowed by the connection policy"
	case "marker_denied":
		return "credential marker missing"
	case "headers_denied":
		return "broker-owned header supplied"
	case "ssrf_denied":
		return "destination address not allowed"
	case "public_limit":
		return "public request limit reached"
	default:
		return reason
	}
}

func urlWithCapability(endpoint string, capability *opaque.Bytes) (string, error) {
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Scheme != "http" || parsed.Host == "" {
		return "", errors.New("player-one-vault proxy endpoint is invalid")
	}
	var value string
	err = capability.Use(func(bytes []byte) error { value = string(bytes); return nil })
	if err != nil {
		return "", err
	}
	parsed.User = url.UserPassword("player-one-vault", value)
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
		return errors.New("player-one-vault response metadata output failed")
	}
	if _, err := io.Copy(stdout, bytes.NewReader(responseBody)); err != nil {
		return errors.New("player-one-vault response body output failed")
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
	file := os.NewFile(uintptr(fd), "player-one-vault-session-capability")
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
		file = os.NewFile(uintptr(fd), "player-one-vault-request-body")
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
		file = os.NewFile(uintptr(fd), "player-one-vault-response-metadata")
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
