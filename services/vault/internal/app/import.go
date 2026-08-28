package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/peer"
	"github.com/agency-agent/easy/native/easy-vault/internal/runtimehelper"
)

const (
	vaultImportURLEnv        = "EASY_VAULT_IMPORT_URL"
	vaultImportCapabilityEnv = "EASY_VAULT_IMPORT_CAPABILITY"
	vaultImportPath          = "/__jobs__/vault/import"
	vaultImportMaxBytes      = 1024 * 1024
	vaultImportResponseBytes = 64 * 1024
)

var vaultImportReferencePattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
var vaultImportCapabilityPattern = regexp.MustCompile(`^agent-import:[A-Za-z0-9_-]{43}$`)

type boundedVaultMaterial struct {
	buffer   bytes.Buffer
	overflow bool
}

func (material *boundedVaultMaterial) Write(value []byte) (int, error) {
	written := len(value)
	remaining := vaultImportMaxBytes - material.buffer.Len()
	if remaining <= 0 {
		material.overflow = true
		return written, nil
	}
	if len(value) > remaining {
		_, _ = material.buffer.Write(value[:remaining])
		material.overflow = true
		return written, nil
	}
	_, _ = material.buffer.Write(value)
	return written, nil
}

func (material *boundedVaultMaterial) Destroy() {
	clear(material.buffer.Bytes())
	material.buffer.Reset()
	material.overflow = false
}

type vaultImportReceipt struct {
	OK  bool `json:"ok"`
	Ref struct {
		Source   string `json:"source"`
		Provider string `json:"provider"`
		ID       string `json:"id"`
	} `json:"ref"`
	CommandRef string `json:"commandRef"`
}

func runAgentVaultImport(
	ctx context.Context,
	arguments []string,
	stdin io.Reader,
	stdout io.Writer,
) error {
	return runAgentVaultImportWithUID(ctx, arguments, stdin, stdout, peer.CurrentUID)
}

func runAgentVaultImportWithUID(
	ctx context.Context,
	arguments []string,
	stdin io.Reader,
	stdout io.Writer,
	currentUID func() (uint32, error),
) error {
	endpointText, endpointFound := os.LookupEnv(vaultImportURLEnv)
	capability, capabilityFound := os.LookupEnv(vaultImportCapabilityEnv)
	_ = os.Unsetenv(vaultImportURLEnv)
	_ = os.Unsetenv(vaultImportCapabilityEnv)
	if !endpointFound || !capabilityFound || !validVaultImportCapability(capability) {
		return errors.New("easy-vault import is not prepared")
	}
	endpoint, err := parseVaultImportURL(endpointText)
	if err != nil {
		return err
	}
	uid, err := currentUID()
	if err != nil || uid == 0 {
		return errors.New("easy-vault import requires an isolated Linux identity")
	}
	arguments, err = runtimehelper.Parse(arguments)
	if err != nil {
		return errors.New("usage: easy-vault import -- <command> [arguments...]")
	}

	material := &boundedVaultMaterial{}
	defer material.Destroy()
	command := exec.CommandContext(ctx, arguments[0], arguments[1:]...)
	command.Args = append([]string(nil), arguments...)
	command.Env = withoutVaultImportEnvironment(os.Environ())
	command.Stdin = stdin
	command.Stdout = material
	command.Stderr = io.Discard
	if err := command.Run(); err != nil {
		var exitError *exec.ExitError
		if errors.As(err, &exitError) {
			return fmt.Errorf("easy-vault import source command failed: %w", exitError)
		}
		return errors.New("easy-vault import could not start the source command")
	}
	if material.overflow {
		return errors.New("easy-vault import source output exceeds its size limit")
	}
	if material.buffer.Len() == 0 {
		return errors.New("easy-vault import source output is empty")
	}

	receipt, err := uploadVaultImport(ctx, endpoint, capability, uid, material.buffer.Bytes())
	if err != nil {
		return err
	}
	return json.NewEncoder(stdout).Encode(receipt)
}

func parseVaultImportURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(raw)
	if err != nil || parsed == nil {
		return nil, errors.New("easy-vault import endpoint is invalid")
	}
	port, portErr := strconv.Atoi(parsed.Port())
	if parsed.Scheme != "http" || parsed.Hostname() != "127.0.0.1" ||
		portErr != nil || port < 1 || port > 65535 || parsed.Path != vaultImportPath || parsed.RawQuery != "" ||
		parsed.Fragment != "" || parsed.User != nil {
		return nil, errors.New("easy-vault import endpoint is invalid")
	}
	return parsed, nil
}

func validVaultImportCapability(value string) bool {
	return vaultImportCapabilityPattern.MatchString(value)
}

func withoutVaultImportEnvironment(environment []string) []string {
	filtered := make([]string, 0, len(environment))
	for _, entry := range environment {
		name, _, _ := strings.Cut(entry, "=")
		if name == vaultImportURLEnv || name == vaultImportCapabilityEnv {
			continue
		}
		filtered = append(filtered, entry)
	}
	return filtered
}

func uploadVaultImport(
	ctx context.Context,
	endpoint *url.URL,
	capability string,
	uid uint32,
	material []byte,
) (vaultImportReceipt, error) {
	requestContext, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(
		requestContext,
		http.MethodPut,
		endpoint.String(),
		bytes.NewReader(material),
	)
	if err != nil {
		return vaultImportReceipt{}, errors.New("easy-vault import request could not be created")
	}
	request.Header.Set("Content-Type", "application/octet-stream")
	request.Header.Set("X-Easy-Vault-Import-Capability", capability)
	request.Header.Set("X-Easy-Vault-Runtime-Identity", fmt.Sprintf("uid:%d", uid))
	client := &http.Client{
		Transport: &http.Transport{
			Proxy:             nil,
			DisableKeepAlives: true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("redirects are disabled")
		},
		Timeout: 12 * time.Second,
	}
	response, err := client.Do(request)
	if err != nil {
		return vaultImportReceipt{}, errors.New("easy-vault import could not reach the local gateway")
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, vaultImportResponseBytes+1))
	if err != nil || len(body) > vaultImportResponseBytes || response.StatusCode != http.StatusOK {
		clear(body)
		return vaultImportReceipt{}, errors.New("easy-vault import was rejected by the local gateway")
	}
	defer clear(body)
	var receipt vaultImportReceipt
	if json.Unmarshal(body, &receipt) != nil || !validVaultImportReceipt(receipt) {
		return vaultImportReceipt{}, errors.New("easy-vault import returned an invalid receipt")
	}
	return receipt, nil
}

func validVaultImportReceipt(receipt vaultImportReceipt) bool {
	return receipt.OK && receipt.Ref.Source == "vault" && receipt.Ref.Provider == "easy" &&
		validVaultImportReferenceID(receipt.Ref.ID) &&
		receipt.CommandRef == "vault:{"+receipt.Ref.ID+"}"
}

func validVaultImportReferenceID(value string) bool {
	return vaultImportReferencePattern.MatchString(strings.ToLower(value))
}
