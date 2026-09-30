// Per-entity-type packers: the entry point.
//
// Each packer knows how to enumerate, pack and describe one entity type. The
// manifest records paths and checksums; apply.ts does the reverse. No
// transforms.
//
// The packers themselves live in siblings, split out of this file by
// responsibility (chunk 21) with their bodies unchanged. This file keeps the
// registry and re-exports the surface, so no consumer moved:
//
//   pack-types.ts      the shapes every packer shares
//   pack-files.ts      directory walking and the secret-filename filter
//   pack-skills.ts     project skills, shared skills, system notes, the roots
//   pack-entities.ts   jobs, Workspaces, agents
//   pack-flows.ts      flows and flow providers
//   pack-knowledge.ts  Memory Spaces, contact lists, scheduled tasks
//   pack-chats.ts      chats: transcript, session rows, uploads
//
// The siblings export everything at top level. What is INTERNAL to this domain
// is internal by absence from the re-export list below, which is pinned name
// by name in export-surface.test.ts.

import type { EntityType } from "./manifest.js";
import { chatPacker } from "./pack-chats.js";
import { agentPacker, jobPacker, workspacePacker } from "./pack-entities.js";
import { flowPacker, flowProviderPacker } from "./pack-flows.js";
import { instancePacker } from "./pack-instance.js";
import { contactListPacker, memorySystemPacker, scheduledTaskPacker } from "./pack-knowledge.js";
import { projectSkillPacker, skillPacker, systemNotePacker } from "./pack-skills.js";
import type { EntityPacker, ListContext, ListedEntity } from "./pack-types.js";

export type { EntityPacker, ListContext, ListedEntity, PackContext } from "./pack-types.js";
export { EmptyEntityError } from "./pack-types.js";
export type { PortableFlowTriggerState } from "./pack-flows.js";

// `isSecretPath` is deliberately NOT re-exported: it was private to pack.ts
// before the split and the siblings that need it import it from pack-files
// directly. Re-exporting it here would widen the surface, which is the
// characteristic failure of a split and is what export-surface.test.ts caught.
export { walkFiles, walkFilesAsync } from "./pack-files.js";
export {
  backupSkillRoots,
  backupSystemSkillRoots,
  clearBackupSkillRootOverridesForTests,
  configureSkillRoots,
  configureSystemSkillRoots,
  projectSkillArchiveBase,
  projectSkillPacker,
  skillPacker,
  systemNotePacker,
} from "./pack-skills.js";
export { agentPacker, jobPacker, workspacePacker } from "./pack-entities.js";
export {
  assertPortableFlowSourceRoot,
  flowArchiveSegment,
  flowPacker,
  flowProviderPacker,
  splitFlowId,
} from "./pack-flows.js";
export { contactListPacker, memorySystemPacker, scheduledTaskPacker } from "./pack-knowledge.js";
export { CHAT_BUNDLE_VERSION, chatPacker, maskBundleStrings, portableChatRuntime } from "./pack-chats.js";
export type { ChatBundle, ChatBundleAttachment } from "./pack-chats.js";

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const packers: Record<EntityType, EntityPacker | null> = {
  agent: agentPacker,
  skill: skillPacker, // shared custom skills (~/.openclaw/custom-skills)
  projectSkill: projectSkillPacker,
  systemNote: systemNotePacker,
  workspace: workspacePacker,
  job: jobPacker,
  flow: flowPacker,
  flowProvider: flowProviderPacker,
  memorySystem: memorySystemPacker,
  scheduledTask: scheduledTaskPacker,
  contactList: contactListPacker,
  chat: chatPacker,
  projects: null,
  // The singleton that carries every store no other packer does; only the
  // `instance` scope selects it, and it is packed last.
  instance: instancePacker,
};

export function getPacker(type: EntityType): EntityPacker {
  const packer = packers[type];
  if (!packer) {
    throw new Error(`packer for entity type '${type}' is not yet implemented`);
  }
  return packer;
}

export function hasPacker(type: EntityType): boolean {
  return packers[type] != null;
}

/** Enumerate the selectable items of a type for the export UI's pickers. */
export async function listEntityCandidates(type: EntityType, context?: ListContext): Promise<ListedEntity[]> {
  if (!hasPacker(type)) {
    return [];
  }
  return await getPacker(type).list("all", context);
}
