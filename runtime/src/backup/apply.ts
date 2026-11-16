// Per-entity-type importers: the entry point.
//
// Each applier takes zip entries from a staged archive and writes them into
// live state, recording an undo so a failed import rolls back. When an import
// runs with includeSecrets=false, redacted values are restored from what is
// already live rather than written as the sentinel.
//
// The appliers themselves live in siblings, split out of this file by
// responsibility (chunk 21) with their bodies unchanged. This file keeps the
// registry and re-exports the surface, so no consumer moved:
//
//   apply-types.ts      what every applier is handed, and what one is
//   apply-fs.ts         copying, staged reads, path guards, the undo merge
//   apply-artifacts.ts  portable flow-artifact specs and executable bits
//   apply-skills.ts     project skills, shared skills, system notes, the roots
//   apply-entities.ts   jobs, Workspaces, agents
//   apply-flows.ts      flows and flow providers
//   apply-knowledge.ts  Memory Spaces, contact lists, scheduled tasks
//   apply-chats.ts      chats: transcript, session rows, uploads
//   apply-instance.ts   the `instance` singleton: staged for the boot step
//
// The siblings export everything at top level. What is INTERNAL to this domain
// is internal by absence from the re-export list below, which is pinned name
// by name in export-surface.test.ts.

import { chatApplier } from "./apply-chats.js";
import { agentApplier, jobApplier, workspaceApplier } from "./apply-entities.js";
import { flowApplier, flowProviderApplier } from "./apply-flows.js";
import { instanceApplier } from "./apply-instance.js";
import { contactListApplier, memorySystemApplier, scheduledTaskApplier } from "./apply-knowledge.js";
import { projectSkillApplier, skillApplier, systemNoteApplier } from "./apply-skills.js";
import type { EntityApplier } from "./apply-types.js";
import { INSTANCE_ENTITY_TYPE, type EntityTypeV7 } from "./full-contracts.js";

export type { ApplyContext, CollisionResolution, EntityApplier } from "./apply-types.js";

export {
  backupSkillApplyRoot,
  backupSystemNoteApplyRoots,
  clearBackupApplyRootOverridesForTests,
  configureSkillApplyRoot,
  configureSystemNoteApplyRoots,
  projectSkillApplier,
  skillApplier,
  systemNoteApplier,
} from "./apply-skills.js";
export { agentApplier, jobApplier, workspaceApplier } from "./apply-entities.js";
export { flowApplier, flowProviderApplier } from "./apply-flows.js";
export { contactListApplier, memorySystemApplier, scheduledTaskApplier } from "./apply-knowledge.js";
export { chatApplier, rewriteSessionKeyAgent } from "./apply-chats.js";

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const appliers: Record<EntityTypeV7, EntityApplier | null> = {
  agent: agentApplier,
  skill: skillApplier, // shared custom skills
  projectSkill: projectSkillApplier,
  systemNote: systemNoteApplier,
  workspace: workspaceApplier,
  job: jobApplier,
  flow: flowApplier,
  flowProvider: flowProviderApplier,
  memorySystem: memorySystemApplier,
  scheduledTask: scheduledTaskApplier,
  contactList: contactListApplier,
  chat: chatApplier,
  projects: null,
  // Teams arrive with the instance part's rows; a team has no applier of its own.
  [INSTANCE_ENTITY_TYPE]: instanceApplier,
};

export function getApplier(type: EntityTypeV7): EntityApplier {
  const applier = appliers[type];
  if (!applier) {
    throw new Error(`applier for entity type '${type}' is not yet implemented`);
  }
  return applier;
}

export function hasApplier(type: EntityTypeV7): boolean {
  return appliers[type] != null;
}
