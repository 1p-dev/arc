// Email channel plugin entry — step 1 scaffold.
//
// A full `defineChannelPluginEntry` default export lands in step 2 once the
// ChannelPlugin in src/channel.ts is implemented. Until then, this file only
// re-exports the schema and stub symbols so the plugin manifest validates and
// downstream code (operator inbox bounce surfacing) can import the types.

export { emailChannelStub, CHANNEL_ID } from "./src/channel.js";
export { setEmailRuntime, getEmailRuntime } from "./src/runtime.js";
export {
  EmailAccountConfigSchema,
  EmailChannelConfigSchema,
  EmailFilterConfigSchema,
  EmailInboundConfigSchema,
  EmailOutboundConfigSchema,
  SecretRefSchema,
} from "./src/config-schema.js";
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
