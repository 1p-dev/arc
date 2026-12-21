/**
 * Tool: operator_channel_config
 *
 * Lets an agent configure how the operator wants to be reached: which channels
 * (Telegram, Slack, etc.) and per-urgency routing. Reads and writes the
 * operator's primary contact card (`contact_channels` +
 * `operator_channel_routing` in `orchestration.db`) through the store beside
 * the registry (`channels/operator/store.ts`) -- NOT a section of `1p.json`,
 * whose root schema is strict and crash-loops the runtime on an unknown key,
 * and never touching `operator.json` after the one-time migration.
 *
 * Operations:
 *   - get: return current operator config
 *   - set: merge operator-owned channel targets and/or routing
 *   - clear: remove operator-owned targets and routing for a channel. Targets
 *     the operator verified are removed only on the operator's yes on a card
 *     (`policy/take-on-card.ts`): an agent must not quietly drop the
 *     operator's own alert channels.
 *   - test: send a fixed test message on one channel, to check the channel
 *     is configured and delivering. It carries no text of the caller's and is
 *     not a way to message the operator: that is operator_notify or
 *     operator_ask (mai, 2026-09-26: an agent asked to message the operator
 *     used it, and the operator's reply had nothing to answer).
 *
 * Moved from the plugin in plugin-migration chunk 16; the body is the
 * plugin's. `plugin/src/register-agent-tools.ts` still registers it, through
 * the `player-one/plugin-sdk/player-one-operator-channel` seam, until chunk 23 moves that
 * registrar.
 */

import {
  askOperator,
  cancelOperatorRequest,
  normaliseChannelTargets,
  type OperatorChannelTarget,
} from "../../../channels/operator/registry.js";
import { readOperatorChannelConfig, writeOperatorChannelConfig } from "../../../channels/operator/store.js";
import { agentVerifier } from "../../../flowdown/runtime/contacts.js";
import {
  canonicalizeOperatorRouting,
  mergeOperatorRouting,
  readNotificationChannelDeclaration,
} from "../../../notifications/index.js";
import { textFromUnknown } from "../../../shared/unknown-text.js";
import { visibleOnCard } from "../policy/card-text.js";
import { raiseTakeOnCardPending, type TakeOnCardPendingDeps } from "../policy/take-on-card.js";

const OperatorChannelConfigInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["get", "set", "clear", "test"],
      description:
        "get: read current config. set: merge channel targets and/or routing. clear: remove a channel. test: send a fixed test message to check a channel is configured and delivering; it cannot carry your text and is not a way to message the operator (use operator_notify or operator_ask).",
    },
    channels: {
      type: "object",
      description:
        "For action=set. Object mapping channel id (e.g. 'telegram', 'slack') to its target fields, e.g. { telegram: { chat_id: '12345' } }.",
      additionalProperties: { type: "object" },
    },
    routing: {
      type: "object",
      description:
        "For action=set. Per-level routing arrays, e.g. { default: ['telegram','in-app'], urgent: ['telegram','slack','in-app'], low: ['in-app'] } (legacy keys critical and fyi are also accepted).",
      properties: {
        default: { type: "array", items: { type: "string" } },
        urgent: { type: "array", items: { type: "string" } },
        critical: { type: "array", items: { type: "string" } },
        normal: { type: "array", items: { type: "string" } },
        low: { type: "array", items: { type: "string" } },
        fyi: { type: "array", items: { type: "string" } },
      },
    },
    channel: {
      type: "string",
      description: "For action=clear or action=test: the channel id to operate on.",
    },
  },
} as const;

type ConfigShape = { channels: Record<string, OperatorChannelTarget[]>; routing: Record<string, string[]> };

async function readConfig(): Promise<ConfigShape> {
  const parsed = readOperatorChannelConfig();
  return {
    channels: normaliseChannelTargets(parsed.channels),
    routing: parsed.routing ?? {},
  };
}

async function writeConfig(c: ConfigShape, agentId: string | undefined): Promise<void> {
  await writeOperatorChannelConfig(c, undefined, { verifiedBy: agentVerifier(agentId) });
}

/** The config with one channel's targets and routing removed. */
function withoutChannel(config: ConfigShape, channelId: string): ConfigShape {
  const channels = { ...config.channels };
  delete channels[channelId];
  const routing: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(canonicalizeOperatorRouting(config.routing))) {
    routing[k] = v.filter((c) => c !== channelId);
  }
  return { channels, routing };
}

/** The card's sentence for clearing a channel the operator verified. */
export function clearChannelCardLine(agentId: string | undefined, channelId: string, targets: number): string {
  return (
    `Let agent "${visibleOnCard(agentId ?? "unknown")}" remove your "${visibleOnCard(channelId)}" alert channel ` +
    `(${targets} target${targets === 1 ? "" : "s"} you verified)? Alerts will stop going there.`
  );
}

export function createOperatorChannelConfigTool(
  agentId?: string,
  sessionKey?: string,
  opts: { runId?: string; card?: TakeOnCardPendingDeps } = {},
) {
  return {
    name: "operator_channel_config",
    label: "Configure Operator Channels",
    description:
      "Configure how the operator wants to be reached. Set Telegram chat id, Slack user id, email address, etc., and Current-mode routing per level (urgent, normal, low). A channel can have multiple targets (e.g. two Telegram chats). The inbox always records every item; the active mode picks which channels (including the in-app bell) deliver it. This is a configuration tool: to send the operator a message, use operator_notify, or operator_ask when you need an answer.",
    parameters: OperatorChannelConfigInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const action = params.action as "get" | "set" | "clear" | "test";

      const config = await readConfig();

      switch (action) {
        case "get": {
          return ok({ channels: config.channels, routing: config.routing });
        }

        case "set": {
          // Accepts either a single target object (replaces the existing array
          // with [obj]) or an explicit array. Routing is merged per tier.
          const incomingChannels = (params.channels ?? {}) as Record<string, unknown>;
          const incomingRouting = (params.routing ?? {}) as Record<string, string[]>;

          const merged: Record<string, OperatorChannelTarget[]> = { ...config.channels };
          for (const [chId, value] of Object.entries(incomingChannels)) {
            if (value === null) {
              delete merged[chId];
            } else if (Array.isArray(value)) {
              merged[chId] = value
                .filter((v): v is Record<string, unknown> => v !== null && typeof v === "object")
                .map(coerceTarget);
            } else if (value && typeof value === "object") {
              merged[chId] = [coerceTarget(value as Record<string, unknown>)];
            }
          }

          const newRouting = mergeOperatorRouting(config.routing, incomingRouting);
          const next: ConfigShape = { channels: merged, routing: newRouting };
          await writeConfig(next, agentId);
          return ok({ ...next, message: "Operator channel config updated." });
        }

        case "clear": {
          const channelId = params.channel as string | undefined;
          if (!channelId) {
            return err("missing_param", "channel is required for action=clear");
          }
          // `config.channels` holds only rows the operator verified, so any targets here are theirs: removing them
          // waits for the operator's yes on a card. With none, there is no verified target to ask about.
          const asked = config.channels[channelId] ?? [];
          if (asked.length === 0) {
            const next = withoutChannel(config, channelId);
            await writeConfig(next, agentId);
            return ok({ removed: channelId, ...next });
          }
          const line = clearChannelCardLine(agentId, channelId, asked.length);
          const raised = await raiseTakeOnCardPending(
            {
              line,
              turn: {
                sessionKey: sessionKey ?? null,
                agentId: agentId ?? null,
                ...(opts.runId ? { runId: opts.runId } : {}),
              },
              ...(agentId ? { agentId } : {}),
            },
            async (answer) => {
              if (answer !== "yes") {
                return {
                  event: answer === "expired" ? "expired" : "denied",
                  text:
                    answer === "expired"
                      ? `The operator did not answer the card in time, so the "${channelId}" channel stays. Nothing was changed.`
                      : `The operator said no on the card, so the "${channelId}" channel stays. Nothing was changed.`,
                };
              }
              // Written only if the channel's targets are still as the card showed them.
              const now = await readConfig();
              if (JSON.stringify(now.channels[channelId] ?? []) !== JSON.stringify(asked)) {
                return {
                  event: "denied",
                  text: `The operator said yes on the card, but the "${channelId}" channel changed since you asked, so it was not removed. Nothing was changed. Check it with action=get before asking again.`,
                };
              }
              await writeConfig(withoutChannel(now, channelId), agentId);
              return {
                event: "completed",
                text: `The operator said yes on the card, and the "${channelId}" channel is removed. Continue the task.`,
              };
            },
            opts.card,
          );
          if (!raised.ok) {
            return err(raised.error === "busy" ? "operator_busy" : "operator_unavailable", raised.message);
          }
          return ok({
            channel: channelId,
            pending: true,
            approvalId: raised.approvalId,
            message:
              `The "${channelId}" channel holds targets the operator verified, so I asked the operator on a card to remove it; ` +
              "nothing is changed until they say yes. Carry on with the rest of your work: you will be told in this chat " +
              "when they answer. Do not ask again meanwhile.",
          });
        }

        case "test": {
          const channelId = params.channel as string | undefined;
          if (!channelId) {
            return err("missing_param", "channel is required for action=test");
          }
          const declaration = readNotificationChannelDeclaration(channelId);
          if (declaration && !declaration.testable) {
            return err("not_testable", `Channel '${channelId}' does not support test notifications.`);
          }
          const selfRegistered = declaration?.addressing.kind === "self-registered";
          const targets = config.channels[channelId];
          if (channelId !== "in-app" && !selfRegistered && (!targets || targets.length === 0)) {
            return err("not_configured", `No targets configured for channel '${channelId}'. Use action=set first.`);
          }
          const ts = new Date().toISOString();
          const { requestId, notifiedChannels, failedChannels } = await askOperator({
            question: `Test notification from operator_channel_config at ${ts}`,
            source: { kind: "agent", agentId: agentId ?? "unknown", ...(sessionKey ? { sessionKey } : {}) },
            urgency: "low",
            channels: [channelId],
            expectReply: false,
            kind: "test",
          });
          // Test sends are not real questions -- close immediately.
          await cancelOperatorRequest({ requestId, reason: "test_send" });
          const ok_ = notifiedChannels.includes(channelId);
          return ok({
            channel: channelId,
            ok: ok_,
            failed: failedChannels,
            error: ok_
              ? undefined
              : (failedChannels.find((f) => f.channel.startsWith(channelId))?.error ?? "send_failed"),
          });
        }
      }
    },
  };
}

function coerceTarget(obj: Record<string, unknown>): OperatorChannelTarget {
  const out: OperatorChannelTarget = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string") {
      out[k] = v;
    } else if (v != null) {
      out[k] = textFromUnknown(v);
    }
  }
  return out;
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}

function err(error: string, message?: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ error, message }) }] };
}
