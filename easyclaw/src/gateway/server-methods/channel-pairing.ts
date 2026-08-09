import { resolvePairingChannel } from "../../channels/plugins/pairing.js";
import {
  approveChannelPairingCode,
  listChannelPairingRequests,
  type PairingRequest,
} from "../../pairing/pairing-store.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateChannelPairApproveParams,
  validateChannelPairListParams,
} from "../protocol/index.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayRequestHandlers } from "./types.js";

function accountIdFrom(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function projectPairingRequest(request: PairingRequest) {
  const accountId = accountIdFrom(request.meta?.accountId);
  return {
    id: request.id,
    code: request.code,
    createdAt: request.createdAt,
    ...(accountId ? { accountId } : {}),
    ...(typeof request.lastSeenAt === "string" && request.lastSeenAt
      ? { lastSeenAt: request.lastSeenAt }
      : {}),
  };
}

export const channelPairingHandlers: GatewayRequestHandlers = {
  "channel.pair.list": async ({ params, respond }) => {
    if (!validateChannelPairListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid channel.pair.list params: ${formatValidationErrors(validateChannelPairListParams.errors)}`,
        ),
      );
      return;
    }
    const input = params as { channel: string; accountId?: string };
    let channel: ReturnType<typeof resolvePairingChannel>;
    try {
      channel = resolvePairingChannel(input.channel);
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, formatForLog(error)));
      return;
    }
    try {
      const accountId = accountIdFrom(input.accountId);
      const requests = await listChannelPairingRequests(channel, process.env, accountId);
      respond(
        true,
        {
          channel,
          ...(accountId ? { accountId } : {}),
          requests: requests.map(projectPairingRequest),
        },
        undefined,
      );
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(error)));
    }
  },

  "channel.pair.approve": async ({ params, respond }) => {
    if (!validateChannelPairApproveParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid channel.pair.approve params: ${formatValidationErrors(validateChannelPairApproveParams.errors)}`,
        ),
      );
      return;
    }
    const input = params as { channel: string; code: string; accountId?: string };
    let channel: ReturnType<typeof resolvePairingChannel>;
    try {
      channel = resolvePairingChannel(input.channel);
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, formatForLog(error)));
      return;
    }
    try {
      const accountId = accountIdFrom(input.accountId);
      const approved = await approveChannelPairingCode({
        channel,
        code: input.code,
        accountId,
      });
      if (!approved) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `No pending ${channel} pairing request matched that code${accountId ? ` for account ${accountId}` : ""}.`,
          ),
        );
        return;
      }
      const approvedAccountId = accountId ?? accountIdFrom(approved.entry?.meta?.accountId);
      respond(
        true,
        {
          channel,
          ...(approvedAccountId ? { accountId: approvedAccountId } : {}),
          id: approved.id,
        },
        undefined,
      );
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(error)));
    }
  },
};
