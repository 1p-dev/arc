import { Type } from "@sinclair/typebox";
import { stringEnum } from "../schema/typebox.js";
import { type AnyAgentTool, jsonResult, readStringParam } from "./common.js";
import { callGatewayTool, readGatewayCallOptions } from "./gateway.js";

const CHANNEL_PAIRING_ACTIONS = ["list", "approve"] as const;

const ChannelPairingToolSchema = Type.Object({
  action: stringEnum(CHANNEL_PAIRING_ACTIONS),
  channel: Type.String({ minLength: 1 }),
  accountId: Type.Optional(Type.String({ minLength: 1 })),
  code: Type.Optional(Type.String({ minLength: 1 })),
  gatewayUrl: Type.Optional(Type.String()),
  gatewayToken: Type.Optional(Type.String()), // secret-scan-ok -- schema field, not a value
  timeoutMs: Type.Optional(Type.Number()),
});

export function createChannelPairingTool(): AnyAgentTool {
  return {
    label: "Channel pairing",
    name: "channel_pairing",
    ownerOnly: true,
    description:
      "List and approve pending inbound DM pairing requests for configured messaging channels. Use list before approve. Approval updates the channel allow-list without using channel credentials.",
    parameters: ChannelPairingToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true });
      const channel = readStringParam(params, "channel", { required: true });
      const accountId = readStringParam(params, "accountId");
      const gatewayOpts = readGatewayCallOptions(params);

      if (action === "list") {
        return jsonResult(
          await callGatewayTool("channel.pair.list", gatewayOpts, {
            channel,
            ...(accountId ? { accountId } : {}),
          }),
        );
      }

      if (action === "approve") {
        const code = readStringParam(params, "code", { required: true });
        return jsonResult(
          await callGatewayTool("channel.pair.approve", gatewayOpts, {
            channel,
            code,
            ...(accountId ? { accountId } : {}),
          }),
        );
      }

      throw new Error(`Unsupported channel pairing action: ${action}`);
    },
  };
}
