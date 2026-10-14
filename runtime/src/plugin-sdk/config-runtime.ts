// Shared config/runtime boundary for plugins that need config loading,
// config writes, or session-store helpers without importing src internals.

// Channel timeout defaults documented by core's schema help. Exposed here so
// the owning extension takes the same values core does, rather than each
// keeping a copy.
export {
  DISCORD_DEFAULT_INBOUND_WORKER_TIMEOUT_MS,
  DISCORD_DEFAULT_LISTENER_TIMEOUT_MS,
} from "../config/discord-timeout-defaults.js";

// Agent deletion has two entry points -- the CLI and the plugin's
// `agent_delete` tool -- and they disagreed about bindings until 2026-08-19.
// Exported here so the plugin shares the rule rather than keeping a copy.
export { partitionBindingsForDeletedAgent, type AgentBindingPartition } from "../config/bindings.js";

export {
  getRuntimeConfigSnapshot,
  loadConfig,
  readConfigFileSnapshotForWrite,
  type ConfigWriteOptions,
  writeConfigFile,
} from "../config/io.js";
export {
  ConfigWriteConflictError,
  isConfigWriteConflictError,
  withConfigWriteLease,
  type ConfigSourceIdentity,
  type ConfigWriteLease,
  type WithConfigWriteLeaseOptions,
} from "../config/write-transaction.js";
export { logConfigUpdated } from "../config/logging.js";
export { updateConfig } from "../commands/models/shared.js";
export { resolveMarkdownTableMode } from "../config/markdown-tables.js";
export {
  resolveChannelGroupPolicy,
  resolveChannelGroupRequireMention,
  type ChannelGroupPolicy,
} from "../config/group-policy.js";
export {
  findGroupLikeAllowFromEntries,
  GROUP_POLICY_BLOCKED_LABEL,
  resolveAllowlistProviderRuntimeGroupPolicy,
  resolveDefaultGroupPolicy,
  resolveOpenProviderRuntimeGroupPolicy,
  warnGroupLikeAllowFromEntriesOnce,
  warnMissingProviderGroupPolicyFallbackOnce,
} from "../config/runtime-group-policy.js";
export {
  isNativeCommandsExplicitlyDisabled,
  resolveNativeCommandsEnabled,
  resolveNativeSkillsEnabled,
} from "../config/commands.js";
export {
  TELEGRAM_COMMAND_NAME_PATTERN,
  normalizeTelegramCommandName,
  resolveTelegramCustomCommands,
} from "../config/telegram-custom-commands.js";
export {
  mapStreamingModeToSlackLegacyDraftStreamMode,
  resolveDiscordPreviewStreamMode,
  resolveSlackNativeStreaming,
  resolveSlackStreamingMode,
  resolveTelegramPreviewStreamMode,
  type SlackLegacyDraftStreamMode,
  type StreamingMode,
} from "../config/discord-preview-streaming.js";
export { resolveActiveTalkProviderConfig } from "../config/talk.js";
export { resolveAgentMaxConcurrent } from "../config/agent-limits.js";
export { loadCronStore, resolveCronStorePath, saveCronStore } from "../cron/store.js";
export { applyModelOverrideToSessionEntry } from "../sessions/model-overrides.js";
export { coerceSecretRef } from "../config/types.secrets.js";
export { AgentEntrySchema } from "../config/zod-schema.agent-runtime.js";
export { isValidAgentId, normalizeAgentId } from "../routing/session-key.js";
export type {
  DiscordAccountConfig,
  DiscordActionConfig,
  DiscordAutoPresenceConfig,
  DiscordExecApprovalConfig,
  DiscordGuildChannelConfig,
  DiscordGuildEntry,
  DiscordIntentsConfig,
  DiscordSlashCommandConfig,
  DmPolicy,
  GroupPolicy,
  MarkdownTableMode,
  PlayerOneConfig,
  ReplyToMode,
  SignalReactionNotificationMode,
  SlackAccountConfig,
  SlackChannelConfig,
  SlackReactionNotificationMode,
  SlackSlashCommandConfig,
  TelegramAccountConfig,
  TelegramActionConfig,
  TelegramDirectConfig,
  TelegramExecApprovalConfig,
  TelegramGroupConfig,
  TelegramInlineButtonsScope,
  TelegramNetworkConfig,
  TelegramTopicConfig,
  TtsConfig,
} from "../config/types.js";
export {
  getSessionEntry,
  loadSessionStore,
  readSessionUpdatedAt,
  recordSessionMetaFromInbound,
  resolveSessionKey,
  listSessionKeysMatching,
  resolveStorePath,
  SessionStore,
  updateLastRoute,
  updateSessionStore,
  updateSessionStoreKeys,
  upsertSessionStoreEntry,
  type SessionResetMode,
  type SessionScope,
} from "../config/sessions.js";
export { resolveGroupSessionKey } from "../config/sessions/group.js";
export {
  evaluateSessionFreshness,
  resolveChannelResetConfig,
  resolveSessionResetPolicy,
  resolveSessionResetType,
  resolveThreadFlag,
} from "../config/sessions/reset.js";
export { resolveSessionStoreEntry } from "../config/sessions/store.js";
export { resolveAllAgentSessionStoreTargetsSync, type SessionStoreTarget } from "../config/sessions/targets.js";
export {
  inspectSessionStoreNamespacesSync,
  type InspectSessionStoreNamespacesOptions,
  type SessionStoreDiscoveryIssue,
  type SessionStoreInspectionIssue,
  type SessionStoreInspectionReport,
  type SessionStoreLegacySource,
  type SessionStoreMigrationState,
  type SessionStoreNamespaceInspection,
  type SessionStoreNamespaceState,
} from "../config/sessions/inspection.js";
export {
  isDangerousNameMatchingEnabled,
  resolveDangerousNameMatchingEnabled,
} from "../config/dangerous-name-matching.js";
