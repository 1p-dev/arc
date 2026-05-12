// Email channel plugin entry point.
//
// Default export is the plugin entry the OpenClaw host loads via
// plugins.load.paths. Named exports expose the schema, types, runtime, and
// host-binding seam for host code that wants to drive the plugin directly
// (e.g. wire the operator-inbox alert emitter).

import { defineChannelPluginEntry } from "openclaw/plugin-sdk/core";
import { CHANNEL_ID, emailChannelPlugin, bootstrapEmailChannelFromApi } from "./src/channel.js";

export default defineChannelPluginEntry({
  id: CHANNEL_ID,
  name: "Email",
  description:
    "Email channel plugin — IMAP IDLE inbound, SMTP outbound, non-LLM filter pipeline, bounces routed to operator inbox.",
  plugin: emailChannelPlugin,
  setRuntime: (runtime) => {
    console.log(`[email-channel] setRuntime called runtime=${runtime ? "present" : "missing"}`);
  },
  registerFull: (api) => {
    console.log(`[email-channel] registerFull called mode=${api.registrationMode} pluginId=${api.id}`);
    // External channel plugins (unlike bundled extensions like telegram)
    // don't have a framework-owned monitor starter. We bootstrap our own
    // IMAP runtime here at plugin registration time. After this, the
    // lifecycle.onAccountConfigChanged hooks pick up subsequent changes.
    void bootstrapEmailChannelFromApi(api);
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
