import { Type } from "@sinclair/typebox";
import { stringEnum } from "../schema/typebox.js";
import { type AnyAgentTool, jsonResult, readStringParam } from "./common.js";
import { configWriteToolResult } from "./config-tool-results.js";
import { callGatewayTool, readGatewayCallOptions } from "./gateway.js";

/**
 * The operator-facing surface for what happens to an inbound message.
 *
 * Three questions an operator actually asks, and nothing else:
 *   "does this account still reach my agent?"          -> get
 *   "stop this account reaching my agent"              -> set
 *   "what would my email rules do with this message?"  -> test_filters
 *
 * `set` writes through `config.patch`, the same validated, leased,
 * hash-checked writer every other config change uses, rather than a second
 * path into `1p.json`. The filters themselves are written the same way,
 * which is why there is no `set_filters` action here: the email-connect skill
 * carries the patch shape.
 */
const CHANNEL_INBOUND_ACTIONS = ["get", "set", "test_filters"] as const;

const UNCLAIMED_VALUES = ["agent", "none"] as const;

const ChannelInboundToolSchema = Type.Object({
  action: stringEnum(CHANNEL_INBOUND_ACTIONS),
  channel: Type.Optional(Type.String({ minLength: 1 })),
  accountId: Type.Optional(Type.String({ minLength: 1 })),
  // set
  unclaimed: Type.Optional(stringEnum(UNCLAIMED_VALUES)),
  // test_filters
  from: Type.Optional(Type.String({ minLength: 1 })),
  fromName: Type.Optional(Type.String()),
  subject: Type.Optional(Type.String()),
  body: Type.Optional(Type.String()),
  headers: Type.Optional(Type.Record(Type.String(), Type.String())),
  attachments: Type.Optional(
    Type.Array(
      Type.Object({
        filename: Type.String({ minLength: 1 }),
        sizeBytes: Type.Optional(Type.Number()),
        contentType: Type.Optional(Type.String()),
      }),
    ),
  ),
  spf: Type.Optional(stringEnum(["pass", "fail", "softfail", "neutral", "none"] as const)),
  dkim: Type.Optional(stringEnum(["pass", "fail", "none"] as const)),
  dmarc: Type.Optional(stringEnum(["pass", "fail", "quarantine", "reject", "none"] as const)),
  gatewayUrl: Type.Optional(Type.String()),
  gatewayToken: Type.Optional(Type.String()), // secret-scan-ok -- schema field, not a value
  timeoutMs: Type.Optional(Type.Number()),
});

type GatewayCallOptions = ReturnType<typeof readGatewayCallOptions>;

/**
 * Merge-patch one account's `inbound.unclaimed`, read-modify-write against the
 * live config hash so a concurrent edit is refused rather than overwritten.
 */
async function setUnclaimed(params: {
  gatewayOpts: GatewayCallOptions;
  channel: string;
  accountId?: string;
  unclaimed: string;
}): Promise<unknown> {
  type InboundAnswer = { accountId?: string } | undefined;
  const current = await callGatewayTool<InboundAnswer>("channels.inbound.get", params.gatewayOpts, {
    channel: params.channel,
    ...(params.accountId ? { accountId: params.accountId } : {}),
  });
  const accountId = params.accountId ?? current?.accountId;
  if (!accountId) {
    throw new Error(`no account resolved for channel ${params.channel}; pass accountId`);
  }
  const snapshot = await callGatewayTool<{ hash?: string } | undefined>("config.get", params.gatewayOpts, {});
  const patch = {
    channels: {
      [params.channel]: {
        accounts: {
          [accountId]: { inbound: { unclaimed: params.unclaimed } },
        },
      },
    },
  };
  const result = await callGatewayTool("config.patch", params.gatewayOpts, {
    raw: JSON.stringify(patch),
    acknowledged_skills_loaded: true,
    ...(snapshot?.hash ? { baseHash: snapshot.hash } : {}),
  });
  // What changed and the restart, never the whole config the patch answers with.
  return { channel: params.channel, accountId, unclaimed: params.unclaimed, patched: configWriteToolResult(result) };
}

export function createChannelInboundTool(): AnyAgentTool {
  return {
    label: "Channel inbound",
    name: "channel_inbound",
    ownerOnly: true,
    description:
      "Read and change what happens to an inbound message on a channel account. " +
      "get: the account's inbound.unclaimed (agent | none), where the value came from, and the email account's filter block. " +
      "set: change inbound.unclaimed for that account. " +
      "test_filters: a dry run, for email only, answering what this account's filters would do with a message from a given sender with a given subject, without sending anything. " +
      "It reports every filter gate in order, the option that fired, and the spf, dkim and dmarc verdicts the message carries.",
    parameters: ChannelInboundToolSchema,
    execute: async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const action = readStringParam(params, "action", { required: true });
      const accountId = readStringParam(params, "accountId");
      const gatewayOpts = readGatewayCallOptions(params);

      if (action === "get") {
        const channel = readStringParam(params, "channel", { required: true });
        return jsonResult(
          await callGatewayTool("channels.inbound.get", gatewayOpts, {
            channel,
            ...(accountId ? { accountId } : {}),
          }),
        );
      }

      if (action === "set") {
        const channel = readStringParam(params, "channel", { required: true });
        const unclaimed = readStringParam(params, "unclaimed", { required: true });
        if (unclaimed !== "agent" && unclaimed !== "none") {
          throw new Error(`unclaimed must be "agent" or "none", got ${unclaimed}`);
        }
        return jsonResult(await setUnclaimed({ gatewayOpts, channel, accountId, unclaimed }));
      }

      if (action === "test_filters") {
        const channel = readStringParam(params, "channel") ?? "email";
        if (channel !== "email") {
          throw new Error(`test_filters is an email filter dry run; channel ${channel} has no filter block`);
        }
        const from = readStringParam(params, "from", { required: true });
        return jsonResult(
          await callGatewayTool("channels.email.filters.test", gatewayOpts, {
            ...(accountId ? { accountId } : {}),
            message: {
              from,
              fromName: readStringParam(params, "fromName"),
              subject: typeof params.subject === "string" ? params.subject : "",
              body: typeof params.body === "string" ? params.body : "",
              headers: params.headers,
              attachments: params.attachments,
              spf: params.spf,
              dkim: params.dkim,
              dmarc: params.dmarc,
            },
          }),
        );
      }

      throw new Error(`Unsupported channel inbound action: ${action}`);
    },
  };
}
