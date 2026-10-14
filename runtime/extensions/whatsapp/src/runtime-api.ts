export {
  buildChannelConfigSchema,
  createActionGate,
  DEFAULT_ACCOUNT_ID,
  formatWhatsAppConfigAllowFromEntries,
  getChatChannelMeta,
  jsonResult,
  normalizeE164,
  readReactionParams,
  readStringParam,
  resolveWhatsAppGroupIntroHint,
  resolveWhatsAppGroupRequireMention,
  resolveWhatsAppGroupToolPolicy,
  ToolAuthorizationError,
  WhatsAppConfigSchema,
  type ChannelPlugin,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/whatsapp-core";

export {
  createWhatsAppOutboundBase,
  looksLikeWhatsAppTargetId,
  normalizeWhatsAppAllowFromEntries,
  normalizeWhatsAppMessagingTarget,
  resolveWhatsAppSentryRecipients,
  resolveWhatsAppMentionStripRegexes,
  type ChannelMessageActionName,
  type DmPolicy,
  type GroupPolicy,
  type WhatsAppAccountConfig,
} from "player-one/plugin-sdk/whatsapp-shared";
export { isWhatsAppGroupJid, isWhatsAppUserTarget, normalizeWhatsAppTarget } from "./normalize-target.js";
export { resolveWhatsAppOutboundTarget } from "./resolve-outbound-target.js";

// No `monitorWebChannel` here. This barrel is the plugin's light surface: `channel.ts`,
// `normalize.ts` and the top-level `api.ts` import it, and core reaches `api.ts` on the
// gateway's eager path (`cron/isolated-agent/delivery-target.ts`). Re-exporting
// `./channel.runtime.js` from it put the Baileys client, about 9 MB of source, into the
// gateway's module load and the plugin's entry. `channel.ts` loads the channel runtime
// on first use (`loadWhatsAppChannelRuntime` in `shared.ts`), and core goes through
// `plugins/runtime/runtime-whatsapp-boundary.ts`.
