export { reduceInteractiveReply } from "../channels/plugins/outbound/interactive.js";
export type {
  InteractiveButtonStyle,
  InteractiveReply,
  InteractiveReplyBlock,
  InteractiveReplyButton,
  InteractiveReplyOption,
  InteractiveReplySelectBlock,
  InteractiveReplyTextBlock,
} from "../interactive/payload.js";
export {
  hasInteractiveReplyBlocks,
  hasReplyChannelData,
  hasReplyContent,
  normalizeInteractiveReply,
  resolveInteractiveTextFallback,
} from "../interactive/payload.js";
export { hasCoreInteractiveHandler } from "../plugins/interactive-core.js";

// Ids a chat message posted before the rename hands back when it is clicked
// (operator ruling 45). The extensions cannot import the canon directly.
export {
  LEGACY_MATTERMOST_SIGNED_CHANNEL_ID_CONTEXT_KEYS,
  LEGACY_MSTEAMS_BUTTON_VALUE_KEYS,
  LEGACY_MSTEAMS_POLL_ID_KEYS,
  LEGACY_MSTEAMS_POLL_NAMESPACES,
  LEGACY_SLACK_ACTION_ID_PREFIXES,
  LEGACY_SLACK_COMMAND_ARG_ACTION_IDS,
  normalizeLegacySlackActionId,
} from "../canon/legacy-names.js";
