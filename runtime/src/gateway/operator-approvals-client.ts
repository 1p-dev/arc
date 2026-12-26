import type { PlayerOneConfig } from "../config/config.js";
import { isChannelOperatorIdentity } from "../infra/exec-approval-chat-approver.js";
import type { ExecApprovalDecision } from "../infra/exec-approvals.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { buildGatewayConnectionDetails } from "./call.js";
import { GatewayClient, type GatewayClientOptions } from "./client.js";
import { resolveGatewayConnectionAuth } from "./connection-auth.js";
import { readInProcessGatewayCredential } from "./in-process-credential.js";
import { grantDirectOperatorApproval } from "./server-methods/operator-exec-approval.js";

const LOCAL_LOOPBACK_URL_SOURCE = "local loopback";
export const DISCORD_EXEC_APPROVALS_CLIENT_DISPLAY_NAME = "Discord Exec Approvals";

export async function createOperatorApprovalsGatewayClient(
  params: Pick<GatewayClientOptions, "clientDisplayName" | "onClose" | "onConnectError" | "onEvent" | "onHelloOk"> & {
    config: PlayerOneConfig;
    gatewayUrl?: string;
  },
): Promise<GatewayClient> {
  const { url: gatewayUrl, urlSource } = buildGatewayConnectionDetails({
    config: params.config,
    url: params.gatewayUrl,
  });
  // Connecting back to the gateway this client runs in: use the credential
  // that gateway resolved at boot, never a second resolution of the config
  // (in-process-credential.ts says why). Any other target resolves as before.
  const inProcess = urlSource === LOCAL_LOOPBACK_URL_SOURCE ? readInProcessGatewayCredential() : undefined;
  const gatewayUrlOverrideSource =
    urlSource === "cli --url" ? "cli" : urlSource === "env PLAYER_ONE_GATEWAY_LISTEN_URL" ? "env" : undefined;
  const auth =
    inProcess ??
    (await resolveGatewayConnectionAuth({
      config: params.config,
      env: process.env,
      urlOverride: gatewayUrlOverrideSource ? gatewayUrl : undefined,
      urlOverrideSource: gatewayUrlOverrideSource,
    }));

  return new GatewayClient({
    url: gatewayUrl,
    token: auth.token,
    password: auth.password,
    clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
    clientDisplayName: params.clientDisplayName,
    mode: GATEWAY_CLIENT_MODES.BACKEND,
    scopes: ["operator.approvals"],
    onEvent: params.onEvent,
    onHelloOk: params.onHelloOk,
    onConnectError: params.onConnectError,
    onClose: params.onClose,
  });
}

/**
 * Start a channel's exec-approval handler without letting it take the
 * channel down.
 *
 * The handler only relays approval questions; the channel is how the operator
 * reaches their agents at all. A handler that cannot start (its gateway
 * credential will not resolve, the socket refuses) is logged and left off,
 * and the channel carries on: on mai, 2026-09-27, a throwing start ended the
 * Telegram monitor at every boot. Returns whether the handler started.
 */
export async function startExecApprovalHandlerSafely(params: {
  handler: { start: () => Promise<void> };
  /** Names the handler in the log line, e.g. "telegram exec approvals (main)". */
  label: string;
  log: (message: string) => void;
}): Promise<boolean> {
  try {
    await params.handler.start();
    return true;
  } catch (err) {
    params.log(
      `${params.label}: approval client did not start, so approvals will not be offered here; the channel keeps running: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return false;
  }
}

/**
 * Resolve an exec approval over an operator-approvals gateway client on behalf
 * of a channel button click, issuing a single-use in-process operator grant
 * only when the pressing user matches `isChannelOperatorIdentity`.
 */
export async function resolveOperatorChannelExecApproval(params: {
  client: GatewayClient;
  cfg: PlayerOneConfig;
  channel: string;
  accountId?: string;
  senderId: string;
  isGroup?: boolean;
  approvalId: string;
  decision: ExecApprovalDecision;
  clientDisplayName: string;
}): Promise<void> {
  const isOperator = isChannelOperatorIdentity({
    cfg: params.cfg,
    channel: params.channel,
    accountId: params.accountId,
    senderId: params.senderId,
    isGroup: params.isGroup === true,
  });
  const revokeGrant =
    isOperator && params.decision !== "deny"
      ? grantDirectOperatorApproval({
          id: params.approvalId,
          decision: params.decision,
          displayName: params.clientDisplayName,
        })
      : undefined;
  try {
    await params.client.request("exec.approval.resolve", {
      id: params.approvalId,
      decision: params.decision,
    });
  } finally {
    revokeGrant?.();
  }
}
