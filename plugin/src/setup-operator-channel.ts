/**
 * Wires the operator-channel module into OpenClaw:
 *   - sync config reader from ~/.openclaw/openclaw.json "operator" section
 *   - outbound sender via openclaw/infra/outbound/message
 *   - flow source callback -> FlowEngine.respondToWait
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
  cancelOperatorRequest as opCancelRequest,
  registerOperatorChannelAdapter as opRegisterAdapter,
  getOperatorChannelAdapter as opGetAdapter,
  normaliseChannelTargets as opNormaliseChannelTargets,
  getOperatorRequest as opGetRequest,
  listOperatorRequests as opListRequests,
  registerOperatorSourceCallback,
  respondToOperatorRequest as opRespondToRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  timeoutPastDeadline as opTimeoutPastDeadline,
  type OperatorConfig,
  type OperatorRequestSource,
  type Urgency,
} from "./operatorChannel.js";
import { inAppAdapter } from "./operatorChannels/inApp.js";
import { createTelegramAdapter } from "./operatorChannels/telegram.js";
import { FlowEngine } from "../../flowdown/lib/engine.js";
import { getEventDispatcher } from "./triggerBoot.js";

function coerceTarget(obj: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string") out[k] = v;
    else if (v != null) out[k] = String(v);
  }
  return out;
}

interface FlowdownEventDispatchDedupe {
  keys: Set<string>;
  timers: Map<string, ReturnType<typeof setTimeout>>;
}

function getFlowdownEventDispatchDedupe(): FlowdownEventDispatchDedupe {
  const globalKey = "__flowdownEventDispatchDedupe";
  const existing = (globalThis as any)[globalKey] as FlowdownEventDispatchDedupe | undefined;
  if (existing) return existing;
  const created: FlowdownEventDispatchDedupe = {
    keys: new Set<string>(),
    timers: new Map<string, ReturnType<typeof setTimeout>>(),
  };
  (globalThis as any)[globalKey] = created;
  return created;
}

function normaliseFlowdownEventChatKey(channel: string, value: string | undefined): string {
  if (!value) return "";
  const parts = value.split(":").filter(Boolean);
  const channelIdx = parts.findIndex((part) => part === channel);
  if (channelIdx >= 0 && parts[channelIdx + 1]) return parts[channelIdx + 1];
  return value;
}

function normaliseFlowdownEventText(text: string | undefined): string {
  if (!text) return "";
  const metadataEnd = "\n```\n\n";
  const markerIdx = text.lastIndexOf(metadataEnd);
  if (markerIdx >= 0) {
    const candidate = text.slice(markerIdx + metadataEnd.length).trim();
    if (candidate) return candidate;
  }
  return text.trim();
}

function flowdownEventTextKey(text: string | undefined): string {
  const normalised = normaliseFlowdownEventText(text);
  if (!normalised) return "";
  return `${normalised.length}:${normalised.slice(0, 160)}`;
}

function rememberFlowdownEventDispatch(key: string, ttlMs = 5_000): boolean {
  if (!key) return true;
  const dedupe = getFlowdownEventDispatchDedupe();
  if (dedupe.keys.has(key)) return false;
  dedupe.keys.add(key);
  const timer = setTimeout(() => {
    dedupe.keys.delete(key);
    dedupe.timers.delete(key);
  }, ttlMs);
  timer.unref();
  dedupe.timers.set(key, timer);
  return true;
}

function markFlowdownEventDispatch(key: string, ttlMs = 5_000): void {
  if (!key) return;
  const dedupe = getFlowdownEventDispatchDedupe();
  if (dedupe.keys.has(key)) return;
  dedupe.keys.add(key);
  const timer = setTimeout(() => {
    dedupe.keys.delete(key);
    dedupe.timers.delete(key);
  }, ttlMs);
  timer.unref();
  dedupe.timers.set(key, timer);
}

function buildFlowdownEventDispatchKey(args: {
  channel: string;
  chatId?: string;
  text?: string;
}): string {
  const channel = args.channel.trim();
  if (!channel) return "";
  return [
    channel,
    normaliseFlowdownEventChatKey(channel, args.chatId),
    flowdownEventTextKey(args.text),
  ].join("|");
}

function buildFlowdownEventFallbackSuppressKey(args: {
  channel: string;
  text?: string;
}): string {
  const channel = args.channel.trim();
  const textKey = flowdownEventTextKey(args.text);
  if (!channel || !textKey) return "";
  return ["typed", channel, textKey].join("|");
}

export function setupOperatorChannel(api: OpenClawPluginApi): void {
  // OpenClaw's own openclaw.json has a strict Zod schema that rejects unknown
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
  // OpenClaw doesn't export a unified send from its plugin-sdk -- only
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

    // Per-channel send via the plugin runtime surface. OpenClaw exposes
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

  // -- flow source callback: route reply to FlowEngine.respondToWait ------
  registerOperatorSourceCallback("flow", async (source, request) => {
    if (source.kind !== "flow") return { handled: false };
    try {
      const engine = (globalThis as any).__flowEngine as FlowEngine | undefined;
      if (!engine) return { handled: false, error: "flow_engine_not_initialised" };
      await engine.respondToWait({
        runId: source.runId,
        dispatchId: source.dispatchId,
        answer: request.answer ?? "",
      });
      return { handled: true };
    } catch (err) {
      return { handled: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Non-flow sources have no auto-resume in v1; the answer sits on the row
  // and the caller (agent / job / cron / webhook) polls operator.getRequest.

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

  api.registerGatewayMethod("operator.listRequests", async ({ params, respond }: any) => {
    try {
      const requests = opListRequests({
        status: params?.status,
        limit: typeof params?.limit === "number" ? params.limit : undefined,
      });
      respond(true, { requests });
    } catch (e: any) {
      respond(false, { error: "list_failed", message: e?.message ?? String(e) });
    }
  });

  api.registerGatewayMethod("operator.getRequest", async ({ params, respond }: any) => {
    try {
      const request = opGetRequest(params?.requestId);
      if (!request) return respond(false, { error: "not_found" });
      respond(true, { request });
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
  // OpenClaw fires inbound_claim only for conversations already bound to
  // our plugin. The Telegram adapter binds the chat at outbound time (via
  // createConversationBindingRecord) so subsequent inbound on that chat
  // arrives here. We delegate to the per-channel adapter; if it matches,
  // we route via respondToOperatorRequest and swallow the message so the
  // agent pipeline never sees the operator's reply.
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

        if (!result.matched) return { handled: false };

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
  // OpenClaw's inbound_claim only fires for conversations that its plugin-
  // dispatch layer has successfully resolved against the loaded-plugin
  // registry. That resolution is failing for us in production even though
  // the plugin is loaded and the hook is registered -- symptom: OpenClaw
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

        if (!result.matched) return;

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

  // -- message_received hook: event-trigger dispatch ----------------------
  // Pass-through fan-out to the Flowdown event primitive. Every inbound
  // normalised message is offered to EventDispatcher, which iterates
  // active "event"-type subscriptions, evaluates each filter, and fires
  // matching flows. Does not claim the message -- the operator-channel
  // hook above and the agent pipeline still see it unchanged.
  //
  // The plugin-hook event shape (openclaw/src/plugins/types.ts --
  // PluginHookMessageReceivedEvent) only surfaces { from, content,
  // timestamp, metadata }. Channel/account/sender/conversation live
  // under `metadata`. We also accept the richer top-level fields as a
  // fallback for any code path that delivers the inbound_claim-style
  // shape (which does surface them flat).
  api.on(
    "message_received",
    async (event: any) => {
      try {
        const dispatcher = getEventDispatcher();
        if (!dispatcher) return;
        const meta = (event && typeof event.metadata === "object" && event.metadata) || {};
        const pick = (top: unknown, nested: unknown): string | undefined =>
          typeof top === "string" && top ? top :
          typeof nested === "string" && nested ? nested :
          undefined;
        const channel = pick(event?.channel, meta.originatingChannel ?? meta.provider);
        if (!channel) return;
        const text = typeof event?.content === "string" ? event.content : undefined;
        const messageType = typeof event?.messageType === "string"
          ? event.messageType
          : (text ? "text" : "unknown");
        const chatId = pick(
          event?.chatId,
          meta.chatId ?? meta.threadId ?? meta.conversationId ?? event?.conversationId ?? event?.from,
        );
        const dispatchKey = buildFlowdownEventDispatchKey({ channel, chatId, text });
        if (!rememberFlowdownEventDispatch(dispatchKey)) return;
        markFlowdownEventDispatch(buildFlowdownEventFallbackSuppressKey({ channel, text }));
        await dispatcher.dispatchChannelMessage({
          channel,
          accountId: pick(event?.accountId, meta.accountId),
          chatId,
          senderId: pick(event?.senderId, meta.senderId),
          messageId: pick(event?.messageId, meta.messageId),
          messageType,
          text,
          raw: event,
        });
      } catch (err) {
        api.logger.warn(
          `[flowdown-event-trigger] message_received dispatch failed: ${(err as Error).message}`,
        );
      }
    },
    { priority: 150 },
  );

  // -- before_agent_start hook: event-trigger fallback --------------------
  // The message_received hook only fires from the auto-reply dispatch
  // path; account-bound inbounds (Telegram support bot -> Example Org
  // agent, etc.) go straight into the agent runner and skip that path,
  // so message_received is never emitted for them. before_agent_start
  // runs on every agent dispatch, including those direct routes, and
  // the context carries channelId + sessionKey + agentId. We use it as
  // a fallback dispatch into EventDispatcher so channel-message
  // triggers fire regardless of which inbound path the message took.
  //
  // Deduplicated against the message_received listener via a shared
  // global short-window set. The global store is intentional: OpenClaw
  // evaluates plugin exports more than once per boot, so closure-local
  // Sets do not protect against duplicate hook effects.
  api.on(
    "before_agent_start",
    async (event: any, ctx: any) => {
      try {
        const dispatcher = getEventDispatcher();
        if (!dispatcher) return;
        const channel = typeof ctx?.channelId === "string" ? ctx.channelId : undefined;
        if (!channel) return;  // UI / in-app agent calls have no channelId; skip
        const prompt = typeof event?.prompt === "string" ? event.prompt : "";
        if (!prompt) return;
        const text = normaliseFlowdownEventText(prompt);
        const sessionKey = typeof ctx?.sessionKey === "string" ? ctx.sessionKey : "";

        // Derive chatId from sessionKey where possible -- format varies per
        // channel. Typical shapes: "<channel>:<chat>", "<channel>:<chat>:<thread>",
        // or "agent:<agentId>:<channel>:<chat>". Best-effort; filters that
        // need the chatId can match on account/text instead if absent.
        let chatId: string | undefined;
        if (sessionKey) {
          const parts = sessionKey.split(":").filter(Boolean);
          const chanIdx = parts.findIndex((p) => p === channel);
          if (chanIdx >= 0 && parts[chanIdx + 1]) chatId = parts[chanIdx + 1];
          else if (parts.length > 1) chatId = parts[parts.length - 1];
        }

        const dispatchKey = buildFlowdownEventDispatchKey({
          channel,
          chatId: chatId ?? sessionKey,
          text,
        });
        const fallbackSuppressKey = buildFlowdownEventFallbackSuppressKey({ channel, text });
        if (fallbackSuppressKey && !rememberFlowdownEventDispatch(fallbackSuppressKey)) return;
        if (!rememberFlowdownEventDispatch(dispatchKey)) return;

        await dispatcher.dispatchChannelMessage({
          channel,
          chatId,
          messageType: "text",
          text,
          raw: { event, ctx },
        });
      } catch (err) {
        api.logger.warn(
          `[flowdown-event-trigger] before_agent_start dispatch failed: ${(err as Error).message}`,
        );
      }
      // return undefined -- we don't override model/provider
    },
    { priority: 150 },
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
