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
 *   - set: merge operator-owned channel targets and/or routing. A set that
 *     would remove or change a target the operator verified waits for the
 *     operator's yes on the same card as clear.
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
  extractNotificationTargetFields,
  mergeOperatorRouting,
  normalizeNotificationChannelId,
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
        "For action=set. Object mapping channel id (e.g. 'telegram', 'slack') to its target fields, e.g. { telegram: { chat_id: '12345' } }. On a channel with several accounts, put the sending account's id in the target as account, e.g. { email: { address: 'sam@example.com', account: 'work' } }; it is not a parameter of its own.",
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

/** A target as the store reads it: its address, and its other fields as one comparable string. */
function storedFields(channelId: string, target: OperatorChannelTarget): { address: string; rest: string } | null {
  const fields = extractNotificationTargetFields(channelId, target, readNotificationChannelDeclaration(channelId));
  if (!fields) {
    return null;
  }
  const meta = fields.targetMetadata
    ? Object.entries(fields.targetMetadata).toSorted(([a], [b]) => a.localeCompare(b))
    : null;
  return { address: fields.address, rest: JSON.stringify([fields.account, fields.label, meta]) };
}

/**
 * The operator-verified targets `next` would remove or change, per channel, read as the store reads them (by address,
 * `writeOperatorChannelConfig`). `before.channels` holds only targets the operator verified. A target survives only if
 * every target `next` gives at its address has its fields unchanged: the store restamps a changed row as the agent's,
 * so it stops being the operator's, even when an unchanged copy is sent beside it.
 */
function droppedOperatorTargets(before: ConfigShape, next: ConfigShape): Record<string, number> {
  const dropped: Record<string, number> = {};
  for (const [channelId, targets] of Object.entries(before.channels)) {
    const sent = (next.channels[channelId] ?? []).map((t) => storedFields(channelId, t));
    let lost = 0;
    for (const target of targets) {
      const want = storedFields(channelId, target);
      if (!want) {
        continue;
      }
      const same = sent.filter((f) => f?.address === want.address);
      if (same.length === 0 || same.some((f) => f?.rest !== want.rest)) {
        lost += 1;
      }
    }
    if (lost > 0) {
      dropped[channelId] = lost;
    }
  }
  return dropped;
}

/** The card's sentence for a set that removes or changes targets the operator verified. */
export function setChannelsCardLine(agentId: string | undefined, dropped: Record<string, number>): string {
  const count = Object.values(dropped).reduce((a, b) => a + b, 0);
  const names = Object.keys(dropped)
    .map((c) => `"${visibleOnCard(c)}"`)
    .join(", ");
  return (
    `Let agent "${visibleOnCard(agentId ?? "unknown")}" remove or change ${count} alert target${count === 1 ? "" : "s"} ` +
    `you verified on ${names}? Alerts may stop going there.`
  );
}

export function createOperatorChannelConfigTool(
  agentId?: string,
  sessionKey?: string,
  opts: { runId?: string; card?: TakeOnCardPendingDeps } = {},
) {
  /**
   * Raise the take-on card for a change to targets the operator verified and answer at once. On the operator's yes
   * the change is built again on the config as it is then, and written only if the operator's targets are still as
   * the card showed them.
   */
  async function askOnCard(ask: {
    line: string;
    what: string;
    asked: ConfigShape;
    build: (now: ConfigShape) => ConfigShape;
    pending: string;
    result?: Record<string, unknown>;
  }) {
    const raised = await raiseTakeOnCardPending(
      {
        line: ask.line,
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
                ? `The operator did not answer the card in time. Nothing was changed in ${ask.what}.`
                : `The operator said no on the card. Nothing was changed in ${ask.what}.`,
          };
        }
        const now = await readConfig();
        if (JSON.stringify(now.channels) !== JSON.stringify(ask.asked.channels)) {
          return {
            event: "denied",
            text: `The operator said yes on the card, but ${ask.what} changed since you asked, so nothing was changed. Check with action=get before asking again.`,
          };
        }
        await writeConfig(ask.build(now), agentId);
        return {
          event: "completed",
          text: `The operator said yes on the card, and the change to ${ask.what} is made. Continue the task.`,
        };
      },
      opts.card,
    );
    if (!raised.ok) {
      return err(raised.error === "busy" ? "operator_busy" : "operator_unavailable", raised.message);
    }
    return ok({
      ...ask.result,
      pending: true,
      approvalId: raised.approvalId,
      message: `${ask.pending}; nothing is changed until they say yes. Carry on with the rest of your work: you will be told in this chat when they answer. Do not ask again meanwhile.`,
    });
  }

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

          const build = (base: ConfigShape): ConfigShape => {
            const merged: Record<string, OperatorChannelTarget[]> = { ...base.channels };
            for (const [rawId, value] of Object.entries(incomingChannels)) {
              // Keyed as the store keys it, so "Telegram" cannot change the operator's "telegram" targets unseen.
              const chId = normalizeNotificationChannelId(rawId) || rawId;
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
            return { channels: merged, routing: mergeOperatorRouting(base.routing, incomingRouting) };
          };

          const next = build(config);
          const dropped = droppedOperatorTargets(config, next);
          if (Object.keys(dropped).length === 0) {
            await writeConfig(next, agentId);
            return ok({ ...next, message: "Operator channel config updated." });
          }
          // Removing or changing targets the operator verified waits for their yes, as clear does.
          return await askOnCard({
            line: setChannelsCardLine(agentId, dropped),
            what: "the alert channels",
            asked: config,
            build,
            pending: `This change removes or changes targets the operator verified (${Object.keys(dropped).join(", ")}), so I asked the operator on a card`,
          });
        }

        case "clear": {
          // Keyed as the store keys it, so "Telegram" finds the operator's "telegram" targets.
          const rawChannel = typeof params.channel === "string" ? params.channel : "";
          const channelId = normalizeNotificationChannelId(rawChannel);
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
          return await askOnCard({
            line: clearChannelCardLine(agentId, channelId, asked.length),
            what: `the "${channelId}" channel`,
            asked: config,
            build: (now) => withoutChannel(now, channelId),
            result: { channel: channelId },
            pending: `The "${channelId}" channel holds targets the operator verified, so I asked the operator on a card to remove it`,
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
