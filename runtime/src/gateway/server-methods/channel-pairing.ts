import { resolvePairingChannel } from "../../channels/plugins/pairing.js";
import {
  approveChannelPairingCode,
  listChannelPairingRequests,
  setChannelAllowFromLabel,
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

/** Who is asking, in words a person knows them by: a handle, else a name. Never longer than a line. */
export function pairingRequestLabel(meta: Record<string, string> | undefined): string | undefined {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const handle = text(meta?.username).replace(/^@+/u, "");
  const name =
    [text(meta?.firstName), text(meta?.lastName)].filter(Boolean).join(" ") || text(meta?.name) || text(meta?.tag);
  const label = handle ? `@${handle}` : name;
  return label ? label.slice(0, 80) : undefined;
}

function projectPairingRequest(request: PairingRequest) {
  const accountId = accountIdFrom(request.meta?.accountId);
  const label = pairingRequestLabel(request.meta);
  return {
    id: request.id,
    code: request.code,
    createdAt: request.createdAt,
    ...(label ? { label } : {}),
    ...(accountId ? { accountId } : {}),
    ...(typeof request.lastSeenAt === "string" && request.lastSeenAt ? { lastSeenAt: request.lastSeenAt } : {}),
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
      // Remember who this is, so the list of who may message the bot shows a name, not a number.
      const label = pairingRequestLabel(approved.entry?.meta);
      if (label) {
        await setChannelAllowFromLabel({ channel, entry: approved.id, label, accountId: approvedAccountId }).catch(
          () => undefined,
        );
      }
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
