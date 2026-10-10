import { migration as updateDbVersionNormalise } from "./2026-08-28-update-db-version-normalise.js";
import { migration as engramOrphanMemorySettings } from "./2026-08-29-engram-orphan-memory-settings.js";
import { migration as easyNameAliases } from "./2026-09-01-easy-name-aliases.js";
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
import type { EasyMigration } from "./types.js";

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
export const EASY_MIGRATIONS: readonly EasyMigration[] = [
  updateDbVersionNormalise,
  engramOrphanMemorySettings,
  easyNameAliases,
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
];
