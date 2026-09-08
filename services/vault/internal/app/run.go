package app

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"time"

	"github.com/agency-agent/easy/native/easy-vault/internal/broker"
	"github.com/agency-agent/easy/native/easy-vault/internal/healthclient"
	"github.com/agency-agent/easy/native/easy-vault/internal/peer"
	"github.com/agency-agent/easy/native/easy-vault/internal/protocol"
)

const usage = "usage: easy-vault <command> [arguments...]"

func Run(ctx context.Context, arguments []string, stdout, stderr io.Writer) int {
	if len(arguments) == 0 {
		_, _ = fmt.Fprintln(stderr, usage)
		return 2
	}
	switch arguments[0] {
	case "broker":
		if err := runBroker(ctx, arguments[1:], stderr); err != nil {
			_, _ = fmt.Fprintln(stderr, err)
			return 1
		}
		return 0
	case "helper":
		return reportRunResult(runHelper(ctx, arguments[1:], os.Stdin, stdout, stderr), stderr)
	case "import":
		return reportRunResult(runAgentVaultImport(ctx, arguments[1:], os.Stdin, stdout), stderr)
	case "request", "release", "use", "proxy", "ssh", "sign":
		return reportRunResult(runHelper(ctx, arguments, os.Stdin, stdout, stderr), stderr)
	case "health":
		if err := runHealth(ctx, arguments[1:], stdout, stderr); err != nil {
			_, _ = fmt.Fprintln(stderr, err)
			return 1
		}
		return 0
	default:
		return reportRunResult(runHelper(ctx, arguments, os.Stdin, stdout, stderr), stderr)
	}
}

func reportRunResult(err error, stderr io.Writer) int {
	if err == nil {
		return 0
	}
	_, _ = fmt.Fprintln(stderr, err)
	var exitError *exec.ExitError
	if errors.As(err, &exitError) {
		if code := childExitCode(exitError.ProcessState); code > 0 {
			return code
		}
	}
	return 1
}

func runBroker(ctx context.Context, arguments []string, stderr io.Writer) error {
	currentUID, err := peer.CurrentUID()
	if err != nil {
		return errors.New("easy-vault broker requires Linux peer credentials")
	}
	flags := flag.NewFlagSet("broker", flag.ContinueOnError)
	flags.SetOutput(stderr)
	controlSocket := flags.String("control-socket", "/run/easy-vault/control.sock", "trusted gateway control socket")
	dataSocket := flags.String("data-socket", "/run/easy-vault/data.sock", "runtime data socket")
	gatewayUID := flags.Uint("gateway-uid", uint(currentUID), "trusted gateway UID")
	authorizationTimeout := flags.Duration("authorization-timeout", 10*time.Second, "per-operation gateway authorisation timeout")
	if err := flags.Parse(arguments); err != nil {
		return err
	}
	if flags.NArg() != 0 || *gatewayUID == 0 || uint64(*gatewayUID) > uint64(^uint32(0)) {
		return errors.New("easy-vault broker options are invalid")
	}
	controlUIDs := map[uint32]struct{}{currentUID: {}, uint32(*gatewayUID): {}}
	server, err := broker.New(broker.Config{
		ControlSocket: *controlSocket, DataSocket: *dataSocket, ControlUIDs: controlUIDs,
		AuthorizationTimeout: *authorizationTimeout, Log: stderr,
	})
	if err != nil {
		return err
	}
	return server.Serve(ctx)
}

func runHealth(ctx context.Context, arguments []string, stdout, stderr io.Writer) error {
	flags := flag.NewFlagSet("health", flag.ContinueOnError)
	flags.SetOutput(stderr)
	controlSocket := flags.String("control-socket", "/run/easy-vault/control.sock", "broker control socket")
	timeout := flags.Duration("timeout", 2*time.Second, "health request timeout")
	if err := flags.Parse(arguments); err != nil {
		return err
	}
	if flags.NArg() != 0 || *timeout <= 0 {
		return errors.New("easy-vault health options are invalid")
	}
	healthContext, cancel := context.WithTimeout(ctx, *timeout)
	defer cancel()
	response, err := healthclient.Check(healthContext, *controlSocket, protocol.DefaultLimits())
	if err != nil {
		return err
	}
	return json.NewEncoder(stdout).Encode(response)
}
