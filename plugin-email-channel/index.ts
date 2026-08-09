// Email channel plugin entry point.
//
// Default export is the plugin entry the OpenClaw host loads via
// plugins.load.paths. Named exports expose the schema, types, runtime, and
// host-binding seam for host code that wants to drive the plugin directly
// (e.g. wire the operator-inbox alert emitter).

import { defineChannelPluginEntry } from "openclaw/plugin-sdk/core";
import {
  CHANNEL_ID,
  emailChannelPlugin,
  bootstrapEmailChannel,
  shutdownEmailChannel,
} from "./src/channel.js";
import { setEmailRuntime } from "./src/runtime.js";

export default defineChannelPluginEntry({
  id: CHANNEL_ID,
  name: "Email",
  description:
    "Email channel plugin — IMAP IDLE inbound, SMTP outbound, non-LLM filter pipeline, bounces routed to operator inbox.",
  plugin: emailChannelPlugin,
  // setRuntime fires before registerFull and gives us the in-process
  // runtime helpers (channel.reply.dispatchReplyFromConfig,
  // channel.routing.resolveAgentRoute, config.loadConfig, etc.). We capture
  // it in a module-level container so the inbound dispatch path
  // (host-wiring.ts) can reach it when a fresh email lands.
  setRuntime: (runtime) => {
    setEmailRuntime(runtime);
    console.log("[email-channel] runtime captured");
  },
  registerFull: (api) => {
    // Registration also runs in utility CLI processes. Declare a service here
    // so IMAP starts only when the gateway starts long-lived plugin services.
    api.registerService({
      id: "email-channel-runtime",
      start: (ctx) => bootstrapEmailChannel(ctx),
      stop: () => shutdownEmailChannel(),
    });
  },
});

export {
  CHANNEL_ID,
  emailChannelPlugin,
  getEmailChannelRuntime,
  setEmailChannelBinding,
  shutdownEmailChannel,
  type EmailChannelBinding,
} from "./src/channel.js";
export { EmailChannelRuntime } from "./src/host-wiring.js";
export { setEmailRuntime, getEmailRuntime } from "./src/runtime.js";
export {
  EmailAccountConfigSchema,
  EmailChannelConfigSchema,
  EmailFilterConfigSchema,
  EmailInboundConfigSchema,
  EmailOutboundConfigSchema,
  SecretRefSchema,
} from "./src/config-schema.js";
export {
  InMemoryAlertEmitter,
  type OperatorAlert,
  type OperatorAlertEmitter,
} from "./src/operator-alerts.js";
export { sendEmail } from "./src/outbound/send.js";
export { InMemoryThreadStore, JsonFileThreadStore } from "./src/thread-store.js";
export type {
  AcceptedInbound,
  AutoReplyOutcome,
  BounceOutcome,
  InboundOutcome,
  RejectedInbound,
} from "./src/inbound/pipeline.js";
export type { SessionPeer } from "./src/route/session-key.js";
export type {
  EmailAccountConfig,
  EmailChannelConfig,
  EmailFilterConfig,
  EmailInboundConfig,
  EmailOutboundConfig,
  ResolvedEmailAccount,
  NormalisedInboundEmail,
  BounceClassification,
  FilterDecision,
  OutboundEmail,
  SecretRef,
} from "./src/types.js";
