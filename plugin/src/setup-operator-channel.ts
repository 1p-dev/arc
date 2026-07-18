/**
 * Wires the operator-channel module into EasyClaw:
 *   - sync config reader from openclaw.json "operator" section
 *   - outbound sender via openclaw/infra/outbound/message
 *   - gateway methods (operator.*)
 *   - inbound_claim hook -- token-matched replies are routed to the registry
 *     and swallowed so the agent pipeline never sees them
 *   - timeout sweep on a 60s timer
 */

import * as fs from "fs/promises";
import fsSync from "node:fs";
import * as os from "os";
import * as path from "path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  askOperator as opAskOperator,
  claimOperatorRequestAction as opClaimRequestAction,
  cancelOperatorRequest as opCancelRequest,
  finaliseOperatorRequestAction as opFinaliseRequestAction,
  registerOperatorChannelAdapter as opRegisterAdapter,
  getOperatorChannelAdapter as opGetAdapter,
  normaliseChannelTargets as opNormaliseChannelTargets,
  getOperatorRequest as opGetRequest,
  listOperatorRequests as opListRequests,
  respondToOperatorRequest as opRespondToRequest,
  releaseOperatorRequestAction as opReleaseRequestAction,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  timeoutPastDeadline as opTimeoutPastDeadline,
  type OperatorConfig,
  type OperatorRequestAction,
  type OperatorRequestSource,
  type Urgency,
} from "./operatorChannel.js";
import { inAppAdapter } from "./operatorChannels/inApp.js";
import { createTelegramAdapter } from "./operatorChannels/telegram.js";
import { emitProviderEvent } from "./flowProviderRuntime.js";
import { isConversationLocked } from "./flowConversationLocks.js";
import { projectIdForOperatorRequest } from "./notification-projects.js";

function withProjectId<T extends {
  source: OperatorRequestSource;
  action?: OperatorRequestAction;
}>(
  request: T,
): T & { projectId?: string } {
  const actionProjectId =
    request.action?.kind === "open_chat" ? request.action.projectId : undefined;
  return {
    ...request,
    projectId: actionProjectId ?? projectIdForOperatorRequest(request.source),
  };
}

function coerceTarget(obj: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string") out[k] = v;
    else if (v != null) out[k] = String(v);
  }
  return out;
}

export function setupOperatorChannel(api: OpenClawPluginApi): void {
  // EasyClaw's own openclaw.json has a strict Zod schema that rejects unknown
  // top-level keys; writing `operator` there crashes the gateway on boot. We
  // keep operator config in its own sibling file.
  const CONFIG_PATH = path.join(os.homedir(), ".openclaw", "operator.json");

  // Read + parse operator.json defensively. An empty file (zero bytes from
  // an interrupted write, or a manually-touched file) made JSON.parse throw
  // "Unexpected end of JSON input" and surfaced as a user-visible save error.
  // Treat empty or malformed contents the same as a missing file.
  async function readOperatorConfig(): Promise<{ channels?: unknown; routing?: Record<string, any> }> {
    let raw: string;
    try {
      raw = await fs.readFile(CONFIG_PATH, "utf-8");
    } catch {
      return {};
    }
    if (!raw.trim()) return {};
    try { return JSON.parse(raw); } catch { return {}; }
  }

  // -- sync config reader -------------------------------------------------
  setOperatorConfigReader((): OperatorConfig => {
    try {
      const raw = fsSync.readFileSync(CONFIG_PATH, "utf-8");
      const parsed = JSON.parse(raw) as { channels?: unknown; routing?: Record<string, string[]> };
      return {
        channels: opNormaliseChannelTargets(parsed.channels),
        routing: (parsed.routing ?? {}) as OperatorConfig["routing"],
      };
    } catch {
      return { channels: {}, routing: {} };
    }
  });

  // -- outbound sender --------------------------------------------------
  // EasyClaw doesn't export a unified send from its plugin-sdk -- only
  // per-channel SDKs. We route to whichever `sendMessage<Channel>(to, text,
  // opts?)` function is exposed on `api.runtime.channel.<id>`.

  setOperatorOutboundSender(async ({ channel, target, text, request }) => {
    // Pick the most likely "to" field. Each channel plugin defines its own
    // target shape, but conventionally one of these is the destination.
    // `label` is UI-only and never a target.
    const to =
      target.chat_id ??
      target.user_id ??
      target.address ??
      target.jid ??
      target.phone ??
      target.to ??
      Object.entries(target).find(([k, v]) => k !== "label" && k !== "account" && k !== "accountId" && typeof v === "string")?.[1];
    if (!to) return { ok: false, error: "no_target_field" };

    const accountId = target.account ?? target.accountId ?? undefined;
    const idempotencyKey = `op_${request.id}_${channel}`;

    // Per-channel send via the plugin runtime surface. EasyClaw exposes
    // per-channel SDK methods on `api.runtime.channel.<id>` with the shape
    // `sendMessage<Channel>(to, text, opts?)`. Channel ids and function
    // names were verified from a live mai build:
    //   telegram:  sendMessageTelegram
    //   slack:     sendMessageSlack
    //   discord:   sendMessageDiscord
    //   signal:    sendMessageSignal
    //   whatsapp:  sendMessageWhatsApp  (capital A)
    //   imessage:  sendMessageIMessage  (capital I)
    //   line:      sendMessageLine
    //   matrix:    thread-bindings only, no send function
    //   email:     not a runtime channel on this build
    const CHANNEL_SEND_FN: Record<string, string> = {
      telegram: "sendMessageTelegram",
      slack:    "sendMessageSlack",
      discord:  "sendMessageDiscord",
      signal:   "sendMessageSignal",
      whatsapp: "sendMessageWhatsApp",
      imessage: "sendMessageIMessage",
      line:     "sendMessageLine",
    };
    const runtime = (api as any)?.runtime;
    const channelRuntime = runtime?.channel?.[channel];

    try {
      const fnName = CHANNEL_SEND_FN[channel];
      const sendFn = fnName ? channelRuntime?.[fnName] : undefined;
      if (typeof sendFn !== "function") {
        if (!channelRuntime) {
          return { ok: false, error: `channel '${channel}' not available on this gateway build` };
        }
        return {
          ok: false,
          error: fnName
            ? `'${fnName}' not exposed on api.runtime.channel.${channel}`
            : `channel '${channel}' has no supported send function`,
        };
      }
      // Plugin-sdk send functions are positional: (to, text, opts?).
      await sendFn(to, text, { accountId, idempotencyKey });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Callers are responsible for polling operator.getRequest or using the v2
  // runtime surface. The old Flowdown interpreter auto-resume path is removed.

  // -- gateway methods ----------------------------------------------------
  api.registerGatewayMethod("operator.ask", async ({ params, respond }: any) => {
    try {
      const result = await opAskOperator({
        question: String(params?.question ?? ""),
        context: params?.context,
        source: (params?.source as OperatorRequestSource) ?? { kind: "agent", agentId: "ui" },
        urgency: params?.urgency as Urgency | undefined,
        timeoutMs: typeof params?.timeoutMs === "number" ? params.timeoutMs : undefined,
        channels: Array.isArray(params?.channels) ? params.channels : undefined,
      });
      respond(true, result);
    } catch (e: any) {
      respond(false, { error: "ask_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.respondToRequest", async ({ params, respond }: any) => {
    try {
      const result = await opRespondToRequest({
        requestId: params?.requestId,
        token: params?.token,
        answer: String(params?.answer ?? ""),
        via: params?.via ?? "in-app",
        from: params?.from,
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "respond_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.cancelRequest", async ({ params, respond }: any) => {
    try {
      const result = await opCancelRequest({
        requestId: params?.requestId,
        reason: params?.reason ?? "cancelled_by_operator",
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "cancel_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.claimAction", async ({ params, respond }: any) => {
    try {
      const result = opClaimRequestAction({
        requestId: typeof params?.requestId === "string" ? params.requestId : "",
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "claim_action_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.finaliseAction", async ({ params, respond }: any) => {
    try {
      const result = await opFinaliseRequestAction({
        requestId: typeof params?.requestId === "string" ? params.requestId : "",
        claimToken: typeof params?.claimToken === "string" ? params.claimToken : "",
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "finalise_action_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.releaseAction", async ({ params, respond }: any) => {
    try {
      const result = opReleaseRequestAction({
        requestId: typeof params?.requestId === "string" ? params.requestId : "",
        claimToken: typeof params?.claimToken === "string" ? params.claimToken : "",
      });
      respond(result.ok, result);
    } catch (e: any) {
      respond(false, { error: "release_action_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.listRequests", async ({ params, respond }: any) => {
    try {
      const requests = opListRequests({
        status: params?.status,
        limit: typeof params?.limit === "number" ? params.limit : undefined,
      }).map(withProjectId);
      respond(true, { requests });
    } catch (e: any) {
      respond(false, { error: "list_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.getRequest", async ({ params, respond }: any) => {
    try {
      const request = opGetRequest(params?.requestId);
      if (!request) return respond(false, { error: "not_found" });
      respond(true, { request: withProjectId(request) });
    } catch (e: any) {
      respond(false, { error: "get_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.getConfig", async ({ respond }: any) => {
    try {
      const parsed = await readOperatorConfig();
      respond(true, {
        channels: opNormaliseChannelTargets(parsed.channels),
        routing: parsed.routing ?? {},
      });
    } catch (e: any) {
      respond(false, { error: "get_config_failed", message: e?.message ?? String(e) });
    }
  });

  // setConfig replaces wholesale per channel id. Clients send either:
  //   - an array of targets (canonical: `[{chat_id, label}, {chat_id}]`)
  //   - a single target object (legacy shortcut; wrapped to a one-element array)
  //   - `null` to disable the channel entirely
  // Routing is merged per urgency tier.
  api.registerGatewayMethod("operator.setConfig", async ({ params, respond }: any) => {
    try {
      const existing = await readOperatorConfig();
      const mergedChannels = opNormaliseChannelTargets(existing.channels);

      if (params?.channels && typeof params.channels === "object") {
        for (const [id, value] of Object.entries(params.channels)) {
          if (value === null) {
            delete mergedChannels[id];
          } else if (Array.isArray(value)) {
            const arr = value.filter((v): v is Record<string, unknown> => v !== null && typeof v === "object");
            if (arr.length === 0) delete mergedChannels[id];
            else mergedChannels[id] = arr.map((v) => coerceTarget(v));
          } else if (value && typeof value === "object") {
            mergedChannels[id] = [coerceTarget(value as Record<string, unknown>)];
          }
        }
      }

      const mergedRouting: Record<string, string[]> = { ...(existing.routing ?? {}) } as Record<string, string[]>;
      if (params?.routing && typeof params.routing === "object") {
        for (const [k, v] of Object.entries(params.routing)) {
          if (Array.isArray(v)) mergedRouting[k] = v as string[];
        }
      }

      const next = { channels: mergedChannels, routing: mergedRouting };
      await fs.writeFile(CONFIG_PATH, JSON.stringify(next, null, 2) + "\n", "utf-8");
      respond(true, next);
    } catch (e: any) {
      respond(false, { error: "set_config_failed", message: e?.message ?? String(e) });
    }
  });

  // testChannel sends a throwaway ask to every target on a single channel and
  // returns per-target results. The UI can render one pass/fail per target
  // (tagged `channel[label]` or `channel[#index]`).
  api.registerGatewayMethod("operator.testChannel", async ({ params, respond }: any) => {
    try {
      const channel = String(params?.channel ?? "");
      if (!channel) return respond(false, { error: "missing_param", message: "channel is required" });

      const ts = new Date().toISOString();
      const { requestId, notifiedChannels, failedChannels } = await opAskOperator({
        question: `Test notification from Communication page at ${ts}`,
        source: { kind: "agent", agentId: "ui" },
        urgency: "fyi",
        channels: [channel],
        expectReply: false,
      });
      await opCancelRequest({ requestId, reason: "test_send" });
      const ok_ = notifiedChannels.includes(channel);
      respond(true, {
        ok: ok_,
        notified: notifiedChannels,
        failed: failedChannels,
        error: ok_ ? undefined : failedChannels.find((f) => f.channel.startsWith(channel))?.error ?? "send_failed",
      });
    } catch (e: any) {
      respond(false, { error: "test_failed", message: e?.message ?? String(e) });
    }
  });

  // -- per-channel return adapters ----------------------------------------
  // Each adapter owns its platform's return path (binding/quote-reply/
  // token/etc.). Registered before the inbound_claim hook so the router
  // can find them. See planning/operator-channel-return-paths/README.md.
  opRegisterAdapter(inAppAdapter);
  api.logger.info(
    `[operator-channel] registering telegram adapter with pluginId='${api.id}' pluginName='${api.name}' pluginRoot='${api.rootDir ?? api.source}'`,
  );
  opRegisterAdapter(
    createTelegramAdapter({
      pluginId: api.id,
      pluginName: api.name,
      pluginRoot: api.rootDir ?? api.source,
      log: {
        info: (msg: string) => api.logger.info(`[operator-channel/telegram] ${msg}`),
        warn: (msg: string) => api.logger.warn(`[operator-channel/telegram] ${msg}`),
      },
      sendAck: async ({ chatId, accountId, text, idempotencyKey }) => {
        const sendFn = (api as any)?.runtime?.channel?.telegram?.sendMessageTelegram;
        if (typeof sendFn !== "function") {
          throw new Error("sendMessageTelegram not available on runtime");
        }
        await sendFn(chatId, text, { accountId, idempotencyKey });
      },
    }),
  );

  // -- inbound_claim hook (delegating router) -----------------------------
  // EasyClaw fires inbound_claim only for conversations already bound to
  // our plugin. The Telegram adapter binds the chat at outbound time (via
  // createConversationBindingRecord) so subsequent inbound on that chat
  // arrives here. We try in order:
  //   1. operator-ask match — if a pending request matches, route + claim
  //   2. flow bridge — emit `channel.message` against the channel-adapter
  //      provider; if any active flow subscription matches, claim
  //   3. otherwise, fall through (returning `handled: false`) so the
  //      agent pipeline can handle it as ordinary chat
  api.on(
    "inbound_claim",
    async (event: any) => {
      try {
        const channel = typeof event?.channel === "string" ? event.channel : "";
        if (!channel) return { handled: false };
        const adapter = opGetAdapter(channel);
        if (!adapter || !adapter.enabled()) {
          api.logger.info(
            `[operator-channel] inbound_claim: no adapter for channel='${channel}' (skip)`,
          );
          return { handled: false };
        }
        api.logger.info(
          `[operator-channel] inbound_claim: channel=${channel} chat=${event?.conversationId ?? "?"} -> delegating to adapter`,
        );

        const result = await adapter.onInbound({
          channel,
          content: typeof event.content === "string" ? event.content : "",
          accountId: typeof event.accountId === "string" ? event.accountId : undefined,
          conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
          senderId: typeof event.senderId === "string" ? event.senderId : undefined,
          messageId: typeof event.messageId === "string" ? event.messageId : undefined,
          replyToMessageId:
            typeof event?.metadata?.replyToMessageId === "string"
              ? event.metadata.replyToMessageId
              : undefined,
          isGroup: !!event?.isGroup,
          raw: event,
        });

        if (!result.matched) {
          // No operator-ask matched. Try the flow bridge: if any active
          // flow subscription matches the channel.message event we'd
          // emit, claim the inbound away from the agent pipeline.
          // Two responsibilities here:
          //
          // 1. Best-effort bridge: emit a channel.message event for any
          //    plugin/listener that didn't already pick this up via the
          //    flowdown dispatcher's message_received hook (priority 80).
          //    Dedup on messageId keeps this from double-firing.
          //
          // 2. Claim decision: check our own conversation lock. If the
          //    chat is locked by an active flow, return handled:true so
          //    EasyClaw stops routing this inbound to the agent. The
          //    flows have already fired through the message_received
          //    path at priority 80; we just need to tell EasyClaw
          //    "we're handling this" so the agent stays silent.
          await tryBridgeInboundToFlowDispatcher(api, event, channel);
          const lockChannel = channel;
          const lockAccountId = typeof event?.accountId === "string" ? event.accountId : null;
          const lockConversationId = typeof event?.conversationId === "string" ? event.conversationId : "";
          if (lockChannel && lockConversationId) {
            const lock = isConversationLocked({
              channel: lockChannel,
              accountId: lockAccountId,
              conversationId: lockConversationId,
            });
            if (lock) {
              api.logger.info(
                `[flow-conversation-lock] inbound_claim swallowing inbound on ${lockChannel}/${lockAccountId ?? "*"}/${lockConversationId} — owned by flow ${lock.flowName} (run ${lock.runId ?? "?"})`,
              );
              return { handled: true };
            }
          }
          return { handled: false };
        }

        const matchedRequest = opGetRequest(result.requestId);

        await opRespondToRequest({
          requestId: result.requestId,
          answer: result.answer,
          via: channel,
          from: {
            conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
            senderId: result.senderRef ?? (typeof event.senderId === "string" ? event.senderId : undefined),
          },
        });

        // Best-effort: send a short ack back on the same channel so the
        // operator sees their reply landed. Failures are swallowed.
        if (matchedRequest && adapter.acknowledgeInbound) {
          try {
            await adapter.acknowledgeInbound({
              request: matchedRequest,
              event: {
                channel,
                content: typeof event.content === "string" ? event.content : "",
                accountId: typeof event.accountId === "string" ? event.accountId : undefined,
                conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
                senderId: typeof event.senderId === "string" ? event.senderId : undefined,
              },
            });
          } catch (err) {
            api.logger.warn(
              `[operator-channel] acknowledgeInbound failed: ${(err as Error).message}`,
            );
          }
        }

        return { handled: true };
      } catch (err) {
        api.logger.warn(`[operator-channel] inbound_claim error: ${(err as Error).message}`);
        return { handled: false };
      }
    },
    { priority: 100 },
  );

  // -- message_received hook (fire-and-forget safety net) -----------------
  // EasyClaw's inbound_claim only fires for conversations that its plugin-
  // dispatch layer has successfully resolved against the loaded-plugin
  // registry. That resolution is failing for us in production even though
  // the plugin is loaded and the hook is registered -- symptom: EasyClaw
  // sends "The bound plugin Job Orchestration is not currently loaded" and
  // falls through to the main agent. Investigation ongoing.
  //
  // Until that's root-caused, register a message_received hook too. It
  // runs fire-and-forget on every inbound, CAN'T claim/swallow the
  // message, but CAN wake our waiting flow. The main agent will still see
  // the reply and may respond briefly; the flow advances regardless.
  //
  // The hook short-circuits on the same path the adapter uses, so once
  // the binding dispatch is fixed we can keep or drop this cheaply.
  api.on(
    "message_received",
    async (event: any) => {
      try {
        const channel = typeof event?.channel === "string" ? event.channel : "";
        if (!channel) return;
        const adapter = opGetAdapter(channel);
        if (!adapter || !adapter.enabled()) return;

        const result = await adapter.onInbound({
          channel,
          content: typeof event.content === "string" ? event.content : "",
          accountId: typeof event.accountId === "string" ? event.accountId : undefined,
          conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
          senderId: typeof event.senderId === "string" ? event.senderId : undefined,
          messageId: typeof event.messageId === "string" ? event.messageId : undefined,
          replyToMessageId:
            typeof event?.metadata?.replyToMessageId === "string"
              ? event.metadata.replyToMessageId
              : undefined,
          isGroup: !!event?.isGroup,
          raw: event,
        });

        if (!result.matched) {
          // No operator-ask matched. Best-effort safety-net bridge:
          // emit channel.message for flows. Cannot claim here (this hook
          // is fire-and-forget); the inbound_claim hook does the
          // claiming when EasyClaw routes through it.
          await tryBridgeInboundToFlowDispatcher(api, event, channel);
          return;
        }

        const matchedRequest = opGetRequest(result.requestId);
        await opRespondToRequest({
          requestId: result.requestId,
          answer: result.answer,
          via: channel,
          from: {
            conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
            senderId: result.senderRef ?? (typeof event.senderId === "string" ? event.senderId : undefined),
          },
        });

        if (matchedRequest && adapter.acknowledgeInbound) {
          try {
            await adapter.acknowledgeInbound({
              request: matchedRequest,
              event: {
                channel,
                content: typeof event.content === "string" ? event.content : "",
                accountId: typeof event.accountId === "string" ? event.accountId : undefined,
                conversationId: typeof event.conversationId === "string" ? event.conversationId : undefined,
                senderId: typeof event.senderId === "string" ? event.senderId : undefined,
              },
            });
          } catch (err) {
            api.logger.warn(
              `[operator-channel] message_received ack failed: ${(err as Error).message}`,
            );
          }
        }
      } catch (err) {
        api.logger.warn(
          `[operator-channel] message_received error: ${(err as Error).message}`,
        );
      }
    },
    { priority: 100 },
  );

  // -- timeout sweep ------------------------------------------------------
  if (!(globalThis as any).__operatorTimeoutSweep) {
    (globalThis as any).__operatorTimeoutSweep = true;
    const sweep = setInterval(async () => {
      try { await opTimeoutPastDeadline(); } catch { /* ignore */ }
    }, 60_000);
    sweep.unref();
  }

  api.logger.info("[operator-channel] wired (gateway methods + inbound_claim + outbound + flow callback)");
}

// In-memory dedup cache: messageId → expiry-ms. Both inbound_claim
// and message_received hooks fire for the same message; without this
// each inbound would emit two channel.message events and fire each
// matched flow twice.
const recentBridgedMessageIds = new Map<string, number>();
const BRIDGE_DEDUP_TTL_MS = 5 * 60_000;

function gcRecentBridgedMessageIds(): void {
  const now = Date.now();
  for (const [k, expiresAt] of recentBridgedMessageIds) {
    if (expiresAt < now) recentBridgedMessageIds.delete(k);
  }
}

/**
 * Bridge an inbound channel message into the flow dispatcher as a
 * `channel.message` event against the channel-adapter provider for
 * (channel, accountId). Returns `true` if at least one active flow
 * subscription matched (caller may use that to claim the inbound away
 * from the agent pipeline).
 *
 * Deduplicates on messageId so the inbound_claim and message_received
 * hooks firing for the same message only emit once.
 */
async function tryBridgeInboundToFlowDispatcher(
  api: OpenClawPluginApi,
  event: any,
  channel: string,
): Promise<boolean> {
  try {
    const messageId = typeof event?.messageId === "string" ? event.messageId : undefined;
    gcRecentBridgedMessageIds();
    if (messageId && recentBridgedMessageIds.has(messageId)) {
      // Already bridged by the other hook; the result of that emission
      // already drove (or didn't drive) the claim decision.
      return false;
    }
    if (messageId) {
      recentBridgedMessageIds.set(messageId, Date.now() + BRIDGE_DEDUP_TTL_MS);
    }

    const accountId = typeof event?.accountId === "string" && event.accountId.trim()
      ? event.accountId.trim()
      : "default";
    const providerId = `channel-message-${channel}-${accountId}`;

    const conversationId = typeof event?.conversationId === "string" ? event.conversationId : "";
    const senderId = typeof event?.senderId === "string" ? event.senderId : "";
    const text = typeof event?.content === "string" ? event.content : "";
    const isGroup = !!event?.isGroup;

    const chatId = conversationId.includes(":")
      ? conversationId
      : `${channel}:${conversationId}`;

    const payload = {
      message: {
        channel,
        accountId,
        chatId,
        chatIdBare: conversationId,
        senderId,
        text,
        messageId: messageId ?? null,
        messageType: "text",
        isFromBot: !!event?.isFromBot,
        isGroup,
        replyToMessageId: typeof event?.metadata?.replyToMessageId === "string"
          ? event.metadata.replyToMessageId
          : null,
      },
    };

    const emitted = await emitProviderEvent(api, {
      providerId,
      type: "channel.message",
      payload,
      dedupeKey: messageId ?? null,
      occurredAt: new Date().toISOString(),
    });

    const matched = Array.isArray(emitted?.matchedFlowNames) && emitted.matchedFlowNames.length > 0;
    if (matched) {
      api.logger.info(
        `[operator-channel] channel.message claimed by flow(s): ${emitted.matchedFlowNames.join(", ")}`,
      );
    }
    return matched;
  } catch (err) {
    api.logger.warn(
      `[operator-channel] channel.message dispatch failed: ${(err as Error).message}`,
    );
    return false;
  }
}
