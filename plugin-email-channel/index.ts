// Email channel plugin entry point.
//
// Default export is the plugin entry the OpenClaw host loads via
// plugins.load.paths. Named exports expose the schema, types, runtime, and
// host-binding seam for host code that wants to drive the plugin directly
// (e.g. wire the operator-inbox alert emitter).

import { defineChannelPluginEntry } from "openclaw/plugin-sdk/core";
import { CHANNEL_ID, emailChannelPlugin } from "./src/channel.js";

export default defineChannelPluginEntry({
  id: CHANNEL_ID,
  name: "Email",
  description:
    "Email channel plugin — IMAP IDLE inbound, SMTP outbound, non-LLM filter pipeline, bounces routed to operator inbox.",
  plugin: emailChannelPlugin,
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
