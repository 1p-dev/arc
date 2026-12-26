import type { Command } from "commander";
import type { PlayerOneConfig } from "../../config/config.js";
import { callGateway } from "../../gateway/call.js";
import { HEAP_SNAPSHOT_CLI_TIMEOUT_MS } from "../../infra/heap-snapshot-paths.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
import { withProgress } from "../progress.js";

export const DEFAULT_GATEWAY_CALL_TIMEOUT_MS = 10_000;

/**
 * A forced `usage.status` asks every connected account, only one or two of a provider's at a time, and then each paired
 * computer: over 20 s with many accounts.
 */
const USAGE_STATUS_CLI_TIMEOUT_MS = 60_000;

export const METHOD_DEFAULT_TIMEOUT_MS: Readonly<Record<string, number>> = {
  "debug.heapsnapshot": HEAP_SNAPSHOT_CLI_TIMEOUT_MS,
  "usage.status": USAGE_STATUS_CLI_TIMEOUT_MS,
};

export type GatewayRpcOpts = {
  config?: PlayerOneConfig;
  url?: string;
  token?: string;
  password?: string;
  timeout?: string;
  /** True when the caller explicitly passed `--timeout` on the CLI; false when it came from Commander's default. */
  timeoutExplicit?: boolean;
  expectFinal?: boolean;
  json?: boolean;
};

export function resolveGatewayCliTimeoutMs(
  method: string,
  opts: Pick<GatewayRpcOpts, "timeout" | "timeoutExplicit">,
): number {
  if (opts.timeoutExplicit === true && opts.timeout !== undefined) {
    return Number(opts.timeout);
  }
  if (opts.timeoutExplicit === undefined && opts.timeout !== undefined) {
    return Number(opts.timeout);
  }
  const methodDefault = METHOD_DEFAULT_TIMEOUT_MS[method];
  if (methodDefault !== undefined) {
    return methodDefault;
  }
  return Number(opts.timeout ?? DEFAULT_GATEWAY_CALL_TIMEOUT_MS);
}

export const gatewayCallOpts = (cmd: Command) =>
  cmd
    .option("--url <url>", "Gateway WebSocket URL (defaults to gateway.remote.url when configured)")
    .option("--token <token>", "Gateway token (exposes value in process list; prefer PLAYER_ONE_GATEWAY_TOKEN)")
    .option(
      "--password <password>",
      "Gateway password (exposes value in process list; prefer PLAYER_ONE_GATEWAY_PASSWORD)",
    )
    .option("--timeout <ms>", "Timeout in ms", String(DEFAULT_GATEWAY_CALL_TIMEOUT_MS))
    .option("--expect-final", "Wait for final response (agent)", false)
    .option("--json", "Output JSON", false);

export const callGatewayCli = async (method: string, opts: GatewayRpcOpts, params?: unknown) =>
  withProgress(
    {
      label: `Gateway ${method}`,
      indeterminate: true,
      enabled: opts.json !== true,
    },
    async () =>
      await callGateway({
        config: opts.config,
        url: opts.url,
        token: opts.token,
        password: opts.password,
        method,
        params,
        expectFinal: Boolean(opts.expectFinal),
        timeoutMs: resolveGatewayCliTimeoutMs(method, opts),
        clientName: GATEWAY_CLIENT_NAMES.CLI,
        mode: GATEWAY_CLIENT_MODES.CLI,
      }),
  );
