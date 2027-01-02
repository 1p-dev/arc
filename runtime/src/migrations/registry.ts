import { migration as updateDbVersionNormalise } from "./2026-08-28-update-db-version-normalise.js";
import { migration as engramOrphanMemorySettings } from "./2026-08-29-engram-orphan-memory-settings.js";
import { migration as operatorCardFromBranding } from "./2026-09-23-operator-card-from-branding.js";
import { migration as brandingOperatorFieldsCleanup } from "./2026-09-24-branding-operator-fields-cleanup.js";
import { migration as execPermissionModes } from "./2026-09-24-exec-permission-modes.js";
import { migration as operatorNotesFromMainUserMd } from "./2026-09-24-operator-notes-from-main-user-md.js";
import { migration as xaiSetupDefaultApi } from "./2026-09-25-xai-setup-default-api.js";
import { migration as agentSkillReferences } from "./2026-09-30-agent-skill-references.js";
import { migration as memoryLegacyInboxAdmission } from "./2026-09-30-memory-legacy-inbox-admission.js";
import { migration as memorySpaceWorkspaceGapResume } from "./2026-09-30-memory-space-workspace-gap-resume.js";
import { migration as uiInstances } from "./2026-10-07-ui-instances.js";
import { migration as uiCardDeliveries } from "./2026-10-08-ui-card-deliveries.js";
import { migration as uiCardsRecipes } from "./2026-10-09-ui-cards-recipes.js";
import { migration as uiCardsRecipeShapes } from "./2026-10-10-ui-cards-recipe-shapes.js";
import { migration as uiRecipes } from "./2026-10-14-ui-recipes.js";
import { migration as agentConfigHomePaths } from "./2026-10-15-agent-config-home-paths.js";
import { migration as catalogueLastTextMarkers } from "./2026-10-20-catalogue-last-text-markers.js";
import { migration as sandboxSuggestionsFromFiles } from "./2026-10-20-sandbox-suggestions-from-files.js";
import { migration as sandboxSuggestions } from "./2026-10-20-sandbox-suggestions.js";
import { migration as publicChatMarks } from "./2026-10-21-public-chat-marks.js";
import { migration as shareKindsFold } from "./2026-10-26-share-kinds-fold.js";
import { migration as agentCardFaces } from "./2026-10-27-agent-card-faces.js";
import { migration as agentCards } from "./2026-10-27-agent-cards.js";
import { migration as strandedExecApprovals } from "./2026-11-11-stranded-exec-approvals.js";
import { migration as strandedPluginStateEntries } from "./2026-11-11-stranded-plugin-state-entries.js";
import { migration as messageOriginStamps } from "./2026-11-13-message-origin-stamps.js";
import { migration as scheduledJobCreatorOrigins } from "./2026-11-13-scheduled-job-creator-origins.js";
import { migration as scheduledJobOrigins } from "./2026-11-13-scheduled-job-origins.js";
import { migration as accountPlacesPerKind } from "./2026-11-14-account-places-per-kind.js";
import { migration as pairedDeviceNamesInUse } from "./2026-11-18-paired-device-names-in-use.js";
import { migration as memorySpaceIndexMade } from "./2026-11-20-memory-space-index-made.js";
import { migration as agentPicturesFullSize } from "./2026-11-21-agent-pictures-full-size.js";
import { migration as harnessAgentPictures } from "./2026-11-21-harness-agent-pictures.js";
import { migration as harnessAgentTag } from "./2026-11-21-harness-agent-tag.js";
import { migration as harnessAgentsPractices } from "./2026-11-21-harness-agents-practices.js";
import { migration as harnessHomeDefaultInstructions } from "./2026-11-21-harness-home-default-instructions.js";
import { migration as harnessHomeWorkspaceFiles } from "./2026-11-21-harness-home-workspace-files.js";
import { migration as seededHarnessAgentsInProjects } from "./2026-11-21-seeded-harness-agents-in-projects.js";
import { migration as harnessAgentMarks } from "./2026-11-27-harness-agent-marks.js";
import { migration as mainIdleCompactionDefaults } from "./2026-11-28-main-idle-compaction-defaults.js";
import { migration as operatorChannelsToContactCard } from "./2026-11-30-operator-channels-to-contact-card.js";
import { migration as automationOwnerOrigin } from "./2026-12-07-automation-owner-origin.js";
import { migration as dynamicToolPrivateNetworkOptIn } from "./2026-12-13-dynamic-tool-private-network-opt-in.js";
import { migration as backfillVoiceOperatorParticipation } from "./2026-12-14-backfill-voice-operator-participation.js";
import { migration as clearNonOperatorUnread } from "./2026-12-14-clear-non-operator-unread.js";
import { migration as removeGeminiCliHarness } from "./2026-12-15-remove-gemini-cli-harness.js";
import { migration as backfillFlowConnectionGrants } from "./2026-12-23-backfill-flow-connection-grants.js";
import type { PlayerOneMigration } from "./types.js";

/**
 * Every migration this runtime runs, and the only place they are listed.
 *
 * Add one entry per file in `runtime/src/migrations/`, imported by name. The
 * runner sorts by `id` before running, so the order of this array is not the
 * contract and a merge that reorders it changes nothing.
 *
 * Empty is the normal state: a migration lives here only between the release
 * that introduces it and the release that retires it (see README.md).
 */
export const PLAYER_ONE_MIGRATIONS: readonly PlayerOneMigration[] = [
  updateDbVersionNormalise,
  engramOrphanMemorySettings,
  operatorCardFromBranding,
  operatorNotesFromMainUserMd,
  brandingOperatorFieldsCleanup,
  execPermissionModes,
  xaiSetupDefaultApi,
  agentSkillReferences,
  memorySpaceWorkspaceGapResume,
  memoryLegacyInboxAdmission,
  uiInstances,
  uiCardDeliveries,
  uiCardsRecipes,
  uiCardsRecipeShapes,
  uiRecipes,
  agentConfigHomePaths,
  sandboxSuggestions,
  sandboxSuggestionsFromFiles,
  catalogueLastTextMarkers,
  publicChatMarks,
  shareKindsFold,
  agentCards,
  agentCardFaces,
  strandedPluginStateEntries,
  strandedExecApprovals,
  messageOriginStamps,
  scheduledJobOrigins,
  scheduledJobCreatorOrigins,
  accountPlacesPerKind,
  pairedDeviceNamesInUse,
  memorySpaceIndexMade,
  harnessAgentTag,
  harnessAgentPictures,
  agentPicturesFullSize,
  seededHarnessAgentsInProjects,
  harnessHomeWorkspaceFiles,
  harnessHomeDefaultInstructions,
  harnessAgentsPractices,
  harnessAgentMarks,
  mainIdleCompactionDefaults,
  operatorChannelsToContactCard,
  automationOwnerOrigin,
  dynamicToolPrivateNetworkOptIn,
  backfillVoiceOperatorParticipation,
  clearNonOperatorUnread,
  removeGeminiCliHarness,
  backfillFlowConnectionGrants,
];
